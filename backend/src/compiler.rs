use std::{fs, path::PathBuf, sync::OnceLock};

use chrono::{Datelike, Local, Timelike};
use ropey::Rope;
use typst::{
    diag::{FileError, FileResult},
    eval::Tracer,
    foundations::{Bytes, Datetime},
    syntax::{FileId, Source},
    text::{Font, FontBook},
    Library, World,
};
use comemo::Prehashed;
use typst_svg::svg;

/// 全局字体缓存，启动时加载一次
static FONT_CACHE: OnceLock<(Vec<Font>, Prehashed<FontBook>)> = OnceLock::new();

/// 初始化字体缓存
pub fn init_fonts(font_dir: Option<PathBuf>) {
    FONT_CACHE.get_or_init(|| {
        let fonts = load_fonts(font_dir);
        println!("[fonts] loaded {} fonts", fonts.len());
        let book = Prehashed::new(FontBook::from_fonts(fonts.iter()));
        (fonts, book)
    });
}

fn get_cached_fonts() -> &'static (Vec<Font>, Prehashed<FontBook>) {
    FONT_CACHE.get_or_init(|| {
        let fonts = load_fonts(None);
        let book = Prehashed::new(FontBook::from_fonts(fonts.iter()));
        (fonts, book)
    })
}

/// Load fonts: custom dir + typst-assets + system fonts
fn load_fonts(font_dir: Option<PathBuf>) -> Vec<Font> {
    let mut fonts = Vec::new();
    
    // 1. 加载自定义字体目录
    if let Some(dir) = font_dir {
        load_fonts_from_dir(&dir, &mut fonts);
    }
    
    // 2. 加载 typst-assets 内置字体
    for data in typst_assets::fonts() {
        for font in Font::iter(data.into()) {
            fonts.push(font);
        }
    }
    
    // 3. 加载系统字体（Windows）
    #[cfg(target_os = "windows")]
    {
        if let Some(windir) = std::env::var_os("WINDIR") {
            let fonts_dir = PathBuf::from(windir).join("Fonts");
            load_fonts_from_dir(&fonts_dir, &mut fonts);
        }
    }
    
    // 4. 加载系统字体（Linux/macOS）
    #[cfg(not(target_os = "windows"))]
    {
        for dir in ["/usr/share/fonts", "/usr/local/share/fonts", "~/.fonts"] {
            load_fonts_from_dir(&PathBuf::from(dir), &mut fonts);
        }
    }
    
    fonts
}

fn load_fonts_from_dir(dir: &PathBuf, fonts: &mut Vec<Font>) {
    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                // 递归加载子目录
                load_fonts_from_dir(&path, fonts);
            } else if path.is_file() {
                // 只加载常见字体格式
                if let Some(ext) = path.extension().and_then(|e| e.to_str()) {
                    if matches!(ext.to_lowercase().as_str(), "ttf" | "otf" | "ttc" | "otc") {
                        if let Ok(data) = fs::read(&path) {
                            for font in Font::iter(data.into()) {
                                fonts.push(font);
                            }
                        }
                    }
                }
            }
        }
    }
}

/// Minimal Typst world using a rope as the source.
pub struct SystemWorld {
    library: Prehashed<Library>,
    book: Prehashed<FontBook>,
    main: FileId,
    source: Source,
    fonts: Vec<Font>,
}

impl SystemWorld {
    pub fn new(text: Rope) -> Self {
        let src = Source::detached(text.to_string());
        let main = src.id();
        let library = Library::builder().build();
        Self {
            library: Prehashed::new(library),
            book: get_cached_fonts().1.clone(),
            main,
            source: src,
            fonts: Vec::new(), // 使用缓存的字体
        }
    }
}

impl World for SystemWorld {
    fn library(&self) -> &Prehashed<typst::Library> {
        &self.library
    }

    fn book(&self) -> &Prehashed<FontBook> {
        &self.book
    }

    fn main(&self) -> Source {
        self.source.clone()
    }

    fn source(&self, id: FileId) -> FileResult<Source> {
        if id == self.source.id() {
            Ok(self.source.clone())
        } else {
            Err(FileError::Other(Some("unknown source".into())))
        }
    }

    fn file(&self, _: FileId) -> FileResult<Bytes> {
        Err(FileError::Other(Some("missing".into())))
    }

    fn font(&self, index: usize) -> Option<Font> {
        get_cached_fonts().0.get(index).cloned()
    }

    fn today(&self, _offset: Option<i64>) -> Option<Datetime> {
        let now = Local::now();
        Datetime::from_ymd_hms(
            now.year(),
            now.month() as u8,
            now.day() as u8,
            now.hour() as u8,
            now.minute() as u8,
            now.second() as u8,
        )
    }
}

/// Compile Typst source to SVG (first page).
pub fn compile_to_svg(text: Rope) -> anyhow::Result<String> {
    let world = SystemWorld::new(text);
    let mut tracer = Tracer::new();
    let doc = typst::compile(&world, &mut tracer).map_err(|e| anyhow::anyhow!("{:?}", e))?;
    if doc.pages.is_empty() {
        anyhow::bail!("document has no pages");
    }
    let rendered = svg(&doc.pages[0].frame);
    Ok(rendered)
}
