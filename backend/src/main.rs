//! Axum WebSocket service with in-memory note state and Typst compile-to-SVG on text updates.

use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        Path, State,
    },
    response::IntoResponse,
    routing::get,
    Router,
};
use futures::{SinkExt, StreamExt};
use sqlx::{sqlite::SqlitePoolOptions, Row, SqlitePool};
use ropey::Rope;
use serde::{Deserialize, Serialize};
use std::{collections::HashMap, net::SocketAddr, path::PathBuf, sync::Arc};
use tokio::{
    net::TcpListener,
    sync::{broadcast, Mutex, RwLock},
};

mod compiler;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    // Init SQLite and table.
    let db_path: PathBuf = std::env::var("NOTES_DB_PATH")
        .map(PathBuf::from)
        .or_else(|_| std::env::var("LOCALAPPDATA").map(|p| PathBuf::from(p).join("notebook").join("notes.db")))
        .unwrap_or_else(|_| std::env::temp_dir().join("notes.db"));
    if let Some(parent) = db_path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let db_url = format!("sqlite:///{}", db_path.to_string_lossy().replace('\\', "/"));
    let pool = SqlitePoolOptions::new()
        .max_connections(5)
        .connect(&db_url)
        .await?;
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS notes (id TEXT PRIMARY KEY, content TEXT NOT NULL, updated_at INTEGER NOT NULL)",
    )
    .execute(&pool)
    .await?;

    let state = AppState::new(pool);
    let app = Router::new()
        .route("/ws/notes/:id", get(ws_notes))
        .with_state(state);

    let addr: SocketAddr = "0.0.0.0:3000".parse()?;
    let listener = TcpListener::bind(addr).await?;
    println!("WS listening on {addr}");
    axum::serve(listener, app).await?;
    Ok(())
}

#[derive(Clone)]
struct AppState {
    // Per-note broadcast hubs for fanout; replace with sharded routing in production.
    hubs: Arc<RwLock<HashMap<String, broadcast::Sender<ServerMsg>>>>,
    // Per-note document text state.
    notes: Arc<RwLock<HashMap<String, NoteState>>>,
    pool: SqlitePool,
}

impl AppState {
    fn new(pool: SqlitePool) -> Self {
        Self {
            hubs: Arc::new(RwLock::new(HashMap::new())),
            notes: Arc::new(RwLock::new(HashMap::new())),
            pool,
        }
    }
}

#[derive(Clone)]
struct NoteState {
    rope: Rope,
    rev: i64,
}

async fn ws_notes(
    ws: WebSocketUpgrade,
    Path(note_id): Path<String>,
    State(state): State<AppState>,
) -> impl IntoResponse {
    if let Err(err) = ensure_note_loaded(&state, &note_id).await {
        eprintln!("[ws] ensure_note_loaded failed note={}: {}", note_id, err);
    }
    ws.on_upgrade(move |socket| handle_socket(socket, state, note_id))
}

async fn handle_socket(stream: WebSocket, state: AppState, note_id: String) {
    println!("[ws] client connected note={}", note_id);
    // join or create hub
    let rx = {
        let mut hubs = state.hubs.write().await;
        hubs.entry(note_id.clone())
            .or_insert_with(|| broadcast::channel(256).0)
            .subscribe()
    };

    let (sender, mut receiver) = stream.split();
    let sender = Arc::new(Mutex::new(sender));
    let state_clone = state.clone();
    let note_clone = note_id.clone();

    // Task: consume outbound messages from hub -> client
    let sender_for_rx = sender.clone();
    let mut rx_task = tokio::spawn(async move {
        let mut rx = rx;
        while let Ok(msg) = rx.recv().await {
            if sender_for_rx
                .lock()
                .await
                .send(Message::Text(serde_json::to_string(&msg).unwrap()))
                .await
                .is_err()
            {
                break;
            }
        }
    });

    // Task: handle inbound messages from client -> hub
    let mut tx_task = tokio::spawn(async move {
        let mut broadcaster = {
            let hubs = state_clone.hubs.read().await;
            hubs.get(&note_clone).cloned()
        };

        while let Some(Ok(msg)) = receiver.next().await {
            match msg {
                Message::Text(txt) => {
                    if let Ok(inbound) = serde_json::from_str::<ClientMsg>(&txt) {
                        handle_client_msg(inbound, &state_clone, &note_clone, &mut broadcaster).await;
                    }
                }
                Message::Binary(_) => {
                    // Binary decode path can be added later; ignore for now.
                }
                Message::Close(_) => break,
                Message::Ping(payload) => {
                    let _ = sender
                        .lock()
                        .await
                        .send(Message::Pong(payload))
                        .await;
                }
                Message::Pong(_) => {}
            }
        }
    });

    // await both tasks; if one ends, abort the other
    tokio::select! {
        _ = (&mut rx_task) => tx_task.abort(),
        _ = (&mut tx_task) => rx_task.abort(),
    }
    println!("[ws] client disconnected note={}", note_id);
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
enum ClientMsg {
    Join { client_id: String, token: Option<String> },
    // Provide either full text or ops; ops can be a single object or array.
    TextUpdate { rev: i64, text: Option<String>, ops: Option<serde_json::Value>, ts: i64 },
    Presence { cursor: Option<serde_json::Value>, selection: Option<serde_json::Value> },
}

#[derive(Serialize, Clone)]
#[serde(tag = "type", rename_all = "kebab-case")]
enum ServerMsg {
    Ack { rev: i64 },
    Error { code: String, msg: String, expect_rev: Option<i64> },
    Presence { cursor: Option<serde_json::Value>, selection: Option<serde_json::Value>, ts: i64 },
    CompileUpdate { rev: i64, svg: String },
}

async fn handle_client_msg(
    inbound: ClientMsg,
    state: &AppState,
    note_id: &str,
    broadcaster: &mut Option<broadcast::Sender<ServerMsg>>,
) {
    match inbound {
        ClientMsg::TextUpdate { rev, text, ops, .. } => {
            let new_rev = apply_text_update(state, note_id, rev, text, ops).await;
            if let Some(tx) = broadcaster.as_ref() {
                let _ = tx.send(ServerMsg::Ack { rev: new_rev });
                match render_note(state, note_id).await {
                    Ok(svg) => {
                        let _ = tx.send(ServerMsg::CompileUpdate { rev: new_rev, svg });
                    }
                    Err(_) => {}
                }
            }
        }
        ClientMsg::Presence { cursor, selection } => {
            if let Some(tx) = broadcaster.as_ref() {
                let _ = tx.send(ServerMsg::Presence {
                    cursor,
                    selection,
                    ts: now_ms(),
                });
            }
        }
        ClientMsg::Join { .. } => { /* no-op */ }
    }
}

async fn apply_text_update(
    state: &AppState,
    note_id: &str,
    rev: i64,
    full_text: Option<String>,
    ops: Option<serde_json::Value>,
) -> i64 {
    let mut notes = state.notes.write().await;
    let note = notes.entry(note_id.to_string()).or_insert_with(|| NoteState {
        rope: Rope::new(),
        rev: 0,
    });
    if let Some(text) = full_text {
        note.rope = Rope::from_str(&text);
    } else if let Some(val) = ops {
        if let Some(arr) = val.as_array() {
            for op in arr {
                let _ = apply_json_op(&mut note.rope, op);
            }
        } else {
            let _ = apply_json_op(&mut note.rope, &val);
        }
    }
    note.rev = rev + 1;
    let new_rev = note.rev;
    let content = note.rope.to_string();
    drop(notes);

    let pool = state.pool.clone();
    let note_id_owned = note_id.to_string();
    tokio::spawn(async move {
        if let Err(err) = persist_note(&pool, &note_id_owned, &content).await {
            eprintln!("[db] persist failed note={}: {}", note_id_owned, err);
        }
    });

    new_rev
}

fn apply_json_op(rope: &mut Rope, op: &serde_json::Value) -> anyhow::Result<()> {
    let op_type = op
        .get("type")
        .and_then(|t| t.as_str())
        .ok_or_else(|| anyhow::anyhow!("op missing type"))?;
    match op_type {
        "insert" => {
            let pos = op
                .get("pos")
                .and_then(|p| p.as_u64())
                .ok_or_else(|| anyhow::anyhow!("insert missing pos"))? as usize;
            let text = op
                .get("text")
                .and_then(|t| t.as_str())
                .ok_or_else(|| anyhow::anyhow!("insert missing text"))?;
            if pos > rope.len_chars() {
                anyhow::bail!("insert pos out of bounds");
            }
            rope.insert(pos, text);
        }
        "delete" => {
            let pos = op
                .get("pos")
                .and_then(|p| p.as_u64())
                .ok_or_else(|| anyhow::anyhow!("delete missing pos"))? as usize;
            let len = op
                .get("len")
                .and_then(|l| l.as_u64())
                .ok_or_else(|| anyhow::anyhow!("delete missing len"))? as usize;
            if pos + len > rope.len_chars() {
                anyhow::bail!("delete range out of bounds");
            }
            rope.remove(pos..pos + len);
        }
        _ => anyhow::bail!("unknown op type {}", op_type),
    }
    Ok(())
}

async fn render_note(state: &AppState, note_id: &str) -> anyhow::Result<String> {
    let rope = {
        let notes = state.notes.read().await;
        let note = notes
            .get(note_id)
            .ok_or_else(|| anyhow::anyhow!("note not found"))?;
        note.rope.clone()
    };
    compiler::compile_to_svg(rope)
}

async fn ensure_note_loaded(state: &AppState, note_id: &str) -> anyhow::Result<()> {
    let mut notes = state.notes.write().await;
    if notes.contains_key(note_id) {
        return Ok(());
    }
    if let Some(content) = load_note(&state.pool, note_id).await? {
        notes.insert(
            note_id.to_string(),
            NoteState {
                rope: Rope::from_str(&content),
                rev: 0,
            },
        );
        return Ok(());
    }
    // Not found: insert empty note.
    notes.insert(
        note_id.to_string(),
        NoteState {
            rope: Rope::new(),
            rev: 0,
        },
    );
    persist_note(&state.pool, note_id, "").await?;
    Ok(())
}

async fn load_note(pool: &SqlitePool, note_id: &str) -> anyhow::Result<Option<String>> {
    let rec = sqlx::query("SELECT content FROM notes WHERE id = ?")
        .bind(note_id)
        .fetch_optional(pool)
        .await?;
    Ok(rec.map(|row| row.get::<String, _>("content")))
}

async fn persist_note(pool: &SqlitePool, note_id: &str, content: &str) -> anyhow::Result<()> {
    let now = now_ms();
    sqlx::query(
        "INSERT INTO notes (id, content, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET content=excluded.content, updated_at=excluded.updated_at",
    )
    .bind(note_id)
    .bind(content)
    .bind(now)
    .execute(pool)
    .await?;
    Ok(())
}

fn now_ms() -> i64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}
