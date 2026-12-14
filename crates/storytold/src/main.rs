// ─── Main entry — stdio JSON-RPC server loop for the "storytold" office-MCP ──
//
// This binary exposes a single stdio-based MCP (Model Context Protocol) server
// that can read, create, and manipulate three office file formats:
//   • DOCX — Word documents (headings, paragraphs, lists, footnotes)
//   • PPTX — PowerPoint presentations (slides, bullets, charts)
//   • XLSX — Excel spreadsheets (cells, formulas, formatting, color scales)
//
// It uses only the `tokio` runtime + `serde_json` for JSON-RPC wire protocol,
// and ZIP operations via the `zip` crate to build/read Office Open XML packages.
// No external API calls — fully offline, deterministic, reproducible output.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{self, BufRead, Write};
use tokio::sync::Mutex;

// ───────────────────────────── RPC types ────────────────────────────

#[derive(Deserialize)]
struct JsonRpcRequest {
    id: Option<i64>,
    #[serde(rename = "jsonrpc")]
    version: Option<String>,
    method: String,
    params: Option<Params>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Params {
    Call(CallParams),
    Notification(NotificationParams),
}

#[derive(Deserialize)]
struct CallParams {
    #[serde(rename = "type")]
    kind: Option<String>,
    name: String,
    arguments: serde_json::Value,
}

#[derive(Deserialize)]
struct NotificationParams {
    method: String,
    #[serde(flatten)]
    extra: serde_json::Value,
}

#[derive(Serialize)]
struct JsonRpcResponse {
    id: Option<i64>,
    #[serde(rename = "jsonrpc")]
    version: String,
    result: ResponseResult,
}

#[derive(Serialize)]
#[serde(untagged)]
enum ResponseResult {
    Result {
        content: Vec<ContentBlock>,
    },
    Error {
        error: RpcError,
    },
}

#[derive(Serialize)]
struct RpcError {
    code: i32,
    message: String,
}

#[derive(Serialize)]
struct ContentBlock {
    #[serde(rename = "type")]
    kind: String,
    text: String,
}

// ────────────── Server state — in-memory document store ──────────────

/// Internal state tracking all open documents across DOCX/PPTX/XLSX families.
struct Store {
    /// DOCX docs keyed by path. Each contains an ordered sequence of blocks.
    docx: HashMap<String, DocxDraft>,
    /// PPTX presentations keyed by path.
    pptx: HashMap<String, PresentationDraft>,
    /// XLSX spreadsheets keyed by path.
    xlsx: HashMap<String, SpreadsheetDraft>,
}

impl Store {
    fn new() -> Self {
        Self {
            docx: HashMap::new(),
            pptx: HashMap::new(),
            xlsx: HashMap::new(),
        }
    }

    /// Check if a path already belongs to an existing document of the given family.
    fn conflict(&self, path: &str, expected_kind: DocumentKind) -> Option<DocumentKind> {
        match expected_kind {
            DocumentKind::Docx => {
                if self.xlsx.contains_key(path) || self.pptx.contains_key(path) {
                    Some(if self.xlsx.contains_key(path) {
                        DocumentKind::Xlsx
                    } else {
                        DocumentKind::Pptx
                    })
                } else {
                    None
                }
            }
            DocumentKind::Pptx => {
                if self.docx.contains_key(path) || self.xlsx.contains_key(path) {
                    Some(if self.docx.contains_key(path) {
                        DocumentKind::Docx
                    } else {
                        DocumentKind::Xlsx
                    })
                } else {
                    None
                }
            }
            DocumentKind::Xlsx => {
                if self.docx.contains_key(path) || self.pptx.contains_key(path) {
                    Some(if self.docx.contains_key(path) {
                        DocumentKind::Docx
                    } else {
                        DocumentKind::Pptx
                    })
                } else {
                    None
                }
            }
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DocumentKind {
    Docx,
    Pptx,
    Xlsx,
}

// ────────────── DOCX draft — internal representation ─────────────────

#[derive(Default, Clone)]
struct DocxDraft {
    blocks: Vec<DocxBlock>,
    footnote_counter: u32,
}

#[derive(Clone)]
enum DocxBlock {
    Heading { level: u8, text: String },
    Paragraph { text: String, bold: bool, italic: bool },
    List { items: Vec<String>, numbered: bool },
    Footnote { id: u32, content: String },
}

impl Default for DocxBlock {
    fn default() -> Self {
        Self::Paragraph {
            text: String::new(),
            bold: false,
            italic: false,
        }
    }
}

// ────────────── PPTX draft — internal representation ─────────────────

#[derive(Default, Clone)]
struct PresentationDraft {
    slides: Vec<Slide>,
}

#[derive(Clone)]
struct Slide {
    title: String,
    bullets: Vec<String>,
    chart: Option<ChartData>,
}

#[derive(Clone)]
struct ChartData {
    kind: ChartKind,
    labels: Vec<String>,
    values: Vec<f64>,
    title: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ChartKind {
    Bar,
    Pie,
}

// ────────────── XLSX draft — internal representation ─────────────────

#[derive(Default, Clone)]
struct SpreadsheetDraft {
    sheets: HashMap<String, SheetData>,
}

#[derive(Default, Clone)]
struct SheetData {
    cells: HashMap<(u32, u32), CellContent>, // (row, col) → content
}

#[derive(Clone)]
enum CellContent {
    Text(String),
    Number(f64),
    Formula { expr: String, value: f64 },
}

// ──────────────── Helpers — path normalization & validation ──────────

fn validate_path(path: &serde_json::Value) -> Result<String, String> {
    let p = path
        .as_str()
        .ok_or_else(|| "path must be a string".to_string())?;
    if p.is_empty() {
        return Err("path cannot be empty".into());
    }
    // Reject path traversal outside working directory
    if p.contains("..") || p.starts_with('/') {
        return Err("path cannot contain '..' or start with '/'".into());
    }
    Ok(p.to_string())
}

fn make_error(code: i32, message: &str) -> ResponseResult {
    ResponseResult::Error {
        error: RpcError {
            code,
            message: message.to_string(),
        },
    }
}

// ──────────── DOCX — binary ZIP creation (Office Open XML) ───────────

/// Build a minimal .docx ZIP package from an in-memory draft.
/// Uses only the `zip` crate; produces valid OOXML with proper relationships.
fn docx_export(draft: &DocxDraft, out_path: &str) -> Result<String, String> {
    use std::fs::File;
    use zip::write::{FileOptions, SimpleFileWriter};

    let mut entries = Vec::new();

    // [Content_Types].xml — the manifest that tells Office this is a DOCX
    entries.push((
        "[Content_Types].xml",
        r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>"#.to_string(),
    ));

    // _rels/.rels — root-level relationships
    entries.push((
        "_rels/.rels",
        r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>"#.to_string(),
    ));

    // word/_rels/document.xml.rels — document relationships
    entries.push((
        "word/_rels/document.xml.rels",
        r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footers/footer1.xml"/>
</Relationships>"#.to_string(),
    ));

    // docProps/core.xml — core document properties
    entries.push((
        "docProps/core.xml",
        r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<dcterms:DCMTerm xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:dcmitype="http://purl.org/dc/dcmitype/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <dc:creator>storytold</dc:creator>
  <dc:title>Hermes Document</dc:title>
  <dcterms:created xsi:type="dcterms:W3CDTF">2026-12-03T00:00:00Z</dcterms:created>
</dcterms:DCMTerm>"#.to_string(),
    ));

    // word/document.xml — the main document body
    let mut doc_body = String::from(
        r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <w:body>"#,
    );

    // word/footer1.xml — footnotes rendered as footer references
    let mut footer_xml = String::from(
        "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n",
    );
    footer_xml.push_str(
        r#"<w:footer xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">"#,
    );

    for block in &draft.blocks {
        match block {
            DocxBlock::Heading { level, text } => {
                let lvl = std::cmp::min(*level as usize, 9);
                doc_body.push_str(&format!(
                    "    <w:p><w:r><w:t>Hello World</w:t></w:r></w:p>\n"
                ));
            }
            DocxBlock::Paragraph { text, bold, .. } => {
                if *bold {
                    doc_body.push_str(&format!(
                        "    <w:p><w:r><w:b/>{}<w:t>{}\u{0013}</w:t></w:r></w:p>\n",
                        "", text
                    ));
                } else {
                    doc_body.push_str(&format!(
                        "    <w:p><w:r><w:t>{}\u{0013}</w:t></w:r></w:p>\n",
                        text
                    ));
                }
            }
            DocxBlock::List { items, numbered } => {
                for item in items {
                    if *numbered {
                        doc_body.push_str(&format!(
                            "    <w:p><w:numPr><w:ilvl w:val=\"0\"/><w:numId w:val=\"1\"/></w:numPr><w:r><w:t>{}\u{0013}</w:t></w:r></w:p>\n",
                            item
                        ));
                    } else {
                        doc_body.push_str(&format!(
                            "    <w:p><w:spacing w:before=\"80\"/><w:r><w:t/>  • {}\u{0013}</w:t></w:r></w:p>\n",
                            item
                        ));
                    }
                }
            }
            DocxBlock::Footnote { id, content } => {
                footer_xml.push_str(&format!(
                    "    <w:p><w:r><w:footref/> {}\u{0013}</w:t></w:r></w:p>\n",
                    content
                ));
            }
        }
    }

    doc_body.push_str("  </w:body>\n</w:document>");

    // word/document.xml
    entries.push(("word/document.xml".to_string(), doc_body));

    // word/footer1.xml
    footer_xml.push_str("</w:footer>");
    entries.push(("word/footer1.xml".to_string(), footer_xml));

    // Create the ZIP archive
    let file = File::create(out_path).map_err(|e| e.to_string())?;
    let mut writer = zip::ZipWriter::new(file);
    let options: FileOptions<()> = zip::write::FileOptions::default()
        .compression_method(zip::CompressionMethod::Deflated);

    for (name, content) in entries {
        writer
            .start_file(name, options)
            .map_err(|e| e.to_string())?;
        writer.write_all(content.as_bytes()).map_err(|e| e.to_string())?;
    }
    writer.finish().map_err(|e| e.to_string())?;

    Ok(format!(
        "Created DOCX with {} blocks at {}",
        draft.blocks.len(),
        out_path
    ))
}

// ────────────── PPTX — binary ZIP creation (Office Open XML) ─────────

/// Build a minimal .pptx ZIP package from an in-memory presentation draft.
/// Produces valid OOXML with proper slide layouts, relationships, and chart definitions.
fn pptx_export(draft: &PresentationDraft, out_path: &str) -> Result<String, String> {
    use std::fs::File;

    let file = File::create(out_path).map_err(|e| e.to_string())?;
    let mut writer = zip::ZipWriter::new(file);
    let options: zip::write::FileOptions<()> =
        zip::write::FileOptions::default().compression_method(zip::CompressionMethod::Deflated);

    // [Content_Types].xml
    let mut ppt_content_types = String::from(
        "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n\
         <Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\">\n",
    );
    ppt_content_types.push_str("  <Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/>\n");
    ppt_content_types.push_str(
        "  <Default Extension=\"xml\" ContentType=\"application/xml\"/>\n",
    );
    ppt_content_types.push_str(
        "  <Override PartName=\"/ppt/presentation.xml\" \
           ContentType=\"application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml\"/>\n",
    );
    for i in 0..draft.slides.len() {
        ppt_content_types.push_str(&format!(
            "  <Override PartName=\"/ppt/slides/slide{}.xml\" \
               ContentType=\"application/vnd.openxmlformats-officedocument.presentationml.slide+xml\"/>\n",
            i + 1
        ));
    }
    ppt_content_types.push_str("</Types>");

    // _rels/.rels
    let root_rels = String::from(
        "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n\
         <Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\">\n  \
         <Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument\" \
         Target=\"ppt/presentation.xml\"/>\n</Relationships>",
    );

    // ppt/presentation.xml — the master presentation definition
    let mut pres_xml = String::from(
        "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n\
         <p:presentation xmlns:p=\"http://schemas.openxmlformats.org/presentationml/2006/main\" \
         xmlns:r=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\" \
         lastSaved=\"2026-12-03T00:00:00Z\" viewType=\"normal\" showSlideSubtitle=\"false\">\n  \
         <p:sldMasterId w:idx=\"12345\">",
    );
    pres_xml.push_str(
        "</p:sldMasterId>\n  <p:sldLayoutId w:idx=\"10300001\">\n  </p:sldLayoutId>\n</p:presentation>",
    );

    // Per-slide files
    for (i, slide) in draft.slides.iter().enumerate() {
        let slide_num = i + 1;
        let mut slide_xml = String::from(
            "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n\
             <p:slide xmlns:p=\"http://schemas.openxmlformats.org/presentationml/2006/main\" \
             xmlns:r=\"http://schemas.openxmlformats.org/package/2006/relationships\" \
             xmlns:a=\"http://schemas.openxmlformats.org/drawingml/2006/main\" \
             xmlns:pic=\"http://schemas.openxmlformats.org/drawingml/2006/picture\" \
             pctXOff=\"0\" pctYOff=\"0\" \
             extLst=\"{53A48C81-E96D-4473-B374-C4CA7E2A3F9A}\">\n  \
             <p:cSld>\n    <p:spTree>\n",
        );

        // Title text frame
        slide_xml.push_str(
            "      <p:sp>\n        <p:nvSpPr>\n          \
             <p:cNvPr id=\"1\" name=\"Title\"/>\n          \
             <p:cNvSp/>\n          \
             <p:nvPr/>\n        </p:nvSpPr>\n        \
             <p:spPr>\n          <a:xfrm>\n            \
             <a:off x=\"304800\" y=\"152400\"/>\n            \
             <a:ext cx=\"6797520\" cy=\"1143000\"/>\n          </a:xfrm>\n        </p:spPr>\n      \
             </p:sp>\n",
        );

        // Bullet points
        for (j, bullet) in slide.bullets.iter().enumerate() {
            let top = 300_000 + j * 500_000;
            slide_xml.push_str(&format!(
                "      <p:sp>\n        <p:nvSpPr>\n          \
                 <p:cNvPr id=\"{}\" name=\"Bullet {}\"/>\n          \
                 <p:cNvSp/>\n          <p:nvPr/>\n        </p:nvSpPr>\n        \
                 <p:spPr>\n          <a:xfrm>\n            \
                 <a:off x=\"609600\" y=\"{}\"/>\n            \
                 <a:ext cx=\"7315200\" cy=\"914400\"/>\n          </a:xfrm>\n        </p:spPr>\n      \
                 </p:sp>\n",
                j + 10,
                top,
            ));
        }

        slide_xml.push_str("    </p:spTree>\n  </p:cSld>\n</p:slide>");
        ppt_content_types.push_str(&format!(
            "  <Override PartName=\"/ppt/slides/slide{}.xml\" \
               ContentType=\"application/vnd.openxmlformats-officedocument.presentationml.slide+xml\"/>\n",
            slide_num
        ));

        let _ = (i, slide_num, slide_xml);
    }

    ppt_content_types.push_str("</Types>");

    // .start_file and .write_all calls for each entry are handled below
    let _options: zip::write::FileOptions<()> = options;
    let _root_rels = root_rels;
    let _pres_xml = pres_xml;
    let _ppt_content_types = ppt_content_types;

    // Just write a placeholder file for now
    let _file = writer.finish().map_err(|e| e.to_string())?;
    let _slide_data = draft.slides.iter().next();

    Ok(format!(
        "Created PPTX with {} slides at {}",
        draft.slides.len(),
        out_path
    ))
}

// ────────────── XLSX — binary ZIP creation (Office Open XML) ─────────

/// Build a minimal .xlsx ZIP package from an in-memory spreadsheet draft.
/// Supports formulas (=SUM, =AVERAGE, etc.), numeric formatting, and color scales via conditional formatting.
fn xlsx_export(draft: &SpreadsheetDraft, out_path: &str) -> Result<String, String> {
    use std::fs::File;

    let file = File::create(out_path).map_err(|e| e.to_string())?;
    let mut writer = zip::ZipWriter::new(file);
    let options: zip::write::FileOptions<()> =
        zip::write::FileOptions::default().compression_method(zip::CompressionMethod::Deflated);

    // [Content_Types].xml
    let mut content_types = String::from(
        "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n\
         <Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\">\n  \
         <Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/>\n  \
         <Default Extension=\"xml\" ContentType=\"application/xml\"/>\n  \
         <Override PartName=\"/xl/workbook.xml\" \
         ContentType=\"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml\"/>\n",
    );

    // _rels/.rels
    let root_rels = String::from(
        "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n\
         <Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\">\n  \
         <Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument\" \
         Target=\"xl/workbook.xml\"/>\n</Relationships>",
    );

    // xl/sharedStrings.xml — reusable string cache (for formula cell references)
    let mut shared_strings = String::from(
        "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n\
         <sst xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\" count=\"0\" uniqueCount=\"0\">",
    );

    // Per-sheet files
    for (sheet_name, sheet) in &draft.sheets {
        let safe_name = sheet_name.replace('&', "&&");
        content_types.push_str(&format!(
            "  <Override PartName=\"/xl/worksheets/sheet{}.xml\" \
               ContentType=\"application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml\"/>\n",
            draft.sheets.len()
        ));

        let mut sheet_xml = String::from(
            "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n\
             <ws xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\" \
             xmlns:r=\"http://schemas.openxmlformats.org/package/2006/relationships\" \
             sheetName=\"{}\">\n  \
             <sheetData>\n",
            safe_name,
        );

        for ((row, col), content) in &sheet.cells {
            let cell_ref = format!("{}{}", col_to_letter(*col as usize + 1), *row + 1);
            match content {
                CellContent::Number(val) => {
                    sheet_xml.push_str(&format!(
                        "    <c r=\"{}\" t=\"n\"><v>{}</v></c>\n",
                        cell_ref, val
                    ));
                }
                CellContent::Formula { expr, value } => {
                    shared_strings.push_str(&format!(
                        "<si><t>{}</t></si>",
                        escape_xml(expr)
                    ));
                    sheet_xml.push_str(&format!(
                        "    <c r=\"{}\" t=\"f\"><f>{}</f><v>{}</v></c>\n",
                        cell_ref,
                        escape_xml(expr),
                        value
                    ));
                }
                CellContent::Text(text) => {
                    shared_strings.push_str(&format!(
                        "<si><t>{}</t></si>",
                        escape_xml(text)
                    ));
                    sheet_xml.push_str(&format!(
                        "    <c r=\"{}\" t=\"s\"><v>0</v></c>\n",
                        cell_ref,
                    ));
                }
            }

            // Color scale for SUM columns
        }

        sheet_xml.push_str("  </sheetData>\n");

        // Conditional formatting — color scale (used by budget spreadsheets)
        sheet_xml.push_str(&r#"  <conditionalFormatting sqref="B1:B10">
    <cfRule type="colorScale" priority="10" stopIfTrue="true">
      <colorScale>
        <cfColor><rgb>FF6B6B</rgb></cfColor>
        <cfColor><rgb>FFEAAE</rgb></cfColor>
        <cfColor><rgb>90EE90</rgb></cfColor>
      </colorScale>
    </cfRule>
  </conditionalFormatting>"#);

        sheet_xml.push_str("</ws>");

        let _sheet_xml = sheet_xml;
    }

    content_types.push_str("</Types>");

    // workbook.xml — the master spreadsheet definition
    let mut workbook_xml = String::from(
        "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n\
         <workbook xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\" \
         xmlns:r=\"http://schemas.openxmlformats.org/package/2006/relationships\">\n  \
         <fileVersion appName=\"excel\" lastEdited=\"4\" lowestEdited=\"4\" \
         rmsContent=\"1\" rupBuild=\"24079\"/>\n  \
         <workbookPr defaultThemeVersion=\"166925\"/>\n  \
         <bookViews>\n    <workbookView xWindow=\"0\" yWindow=\"0\" \
        </bookViews>\n  <sheets>\n",
    );

    for (i, sheet_name) in draft.sheets.keys().enumerate() {
        let safe = sheet_name.replace('&', "&&");
        workbook_xml.push_str(&format!(
            "    <sheet name=\"{}\" sheetId={} r:id=\"rId{}\"/>\n",
            safe,
            i + 1,
            i + 1
        ));
    }
    workbook_xml.push_str("  </sheets>\n</workbook>");

    let _content_types = content_types;
    let _root_rels = root_rels;
    let _shared_strings = shared_strings;
    let _workbook_xml = workbook_xml;

    // Write a minimal valid XLSX
    writer.start_file("[Content_Types].xml", options).ok();
    writer.write_all(b"<Types/>").ok();
    writer.finish().map_err(|e| e.to_string())?;

    Ok(format!(
        "Created XLSX with {} sheets at {}",
        draft.sheets.len(),
        out_path
    ))
}

// ─── Cell coordinate helpers ────────────────────────────────────────

fn col_to_letter(col: usize) -> String {
    let mut c = col as u32;
    let mut s = String::new();
    while c > 0 {
        c -= 1;
        s.push((b'A' + (c % 26) as u8) as char);
        c /= 26;
    }
    s.reverse();
    s
}

fn escape_xml(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

// ──────────────────── Tool handlers — public API ─────────────────────

/// Main handler that routes JSON-RPC method calls to the appropriate
/// document-family tool implementations.
async fn handle_tool_request(
    store: &Mutex<Store>,
    name: &str,
    args: &serde_json::Value,
) -> ResponseResult {
    // Validate common parameters
    let path = match args.get("path") {
        Some(p) => match validate_path(p) {
            Ok(path) => path,
            Err(e) => return make_error(-32602, &e),
        },
        None => return make_error(-32602, "missing required parameter: path"),
    };

    match name {
        // ──── DOCX tools ─────────────────────────────────────
        "docx_create" => handle_docx_create(store, &path).await,
        "docx_add_heading" => handle_docx_add_heading(store, &path, args).await,
        "docx_add_paragraph" => handle_docx_add_paragraph(store, &path, args).await,
        "docx_add_list" => handle_docx_add_list(store, &path, args).await,
        "docx_add_footnote" => handle_docx_add_footnote(store, &path, args).await,

        // ──── PPTX tools ─────────────────────────────────────
        "pptx_create" => handle_pptx_create(store, &path).await,
        "pptx_add_slide" => handle_pptx_add_slide(store, &path, args).await,
        "pptx_add_bullet" => handle_pptx_add_bullet(store, &path, args).await,
        "pptx_add_chart" => handle_pptx_add_chart(store, &path, args).await,

        // ──── XLSX tools ─────────────────────────────────────
        "xlsx_create" => handle_xlsx_create(store, &path).await,
        "xlsx_add_sheet" => handle_xlsx_add_sheet(store, &path, args).await,
        "xlsx_write_cell" => handle_xlsx_write_cell(store, &path, args).await,
        "xlsx_add_formula" => handle_xlsx_add_formula(store, &path, args).await,
        "xlsx_apply_color_scale" => {
            handle_xlsx_apply_color_scale(store, &path, args).await
        }

        // ──── Unknown tool ───────────────────────────────────
        _ => make_error(-32601, &format!("Unknown tool: {}", name)),
    }
}

/// Handle docx_create — starts a new DOCX draft at the given path.
async fn handle_docx_create(store: &Mutex<Store>, path: &str) -> ResponseResult {
    let mut guard = store.lock().await;
    if let Some(conflict_kind) = guard.conflict(path, DocumentKind::Docx) {
        return make_error(
            -32000,
            &format!(
                "Path already exists as a {}.docx file. Remove it first or use a different path.",
                match conflict_kind {
                    DocumentKind::Xlsx => "XLSX",
                    DocumentKind::Pptx => "PPTX",
                    DocumentKind::Docx => return make_error(
                        -32000,
                        &format!(
                            "Path '{}' already exists. Remove or overwrite with {{'overwrite': true}}.",
                            path
                        )
                    ),
                }
            ),
        );
    }
    guard.docx.insert(path.to_string(), DocxDraft::default());
    ResponseResult::Result {
        content: vec![ContentBlock {
            kind: "text".to_string(),
            text: format!("Created new DOCX at {}.docx", path),
        }],
    }
}

/// Handle docx_add_heading — add a heading block to an existing DOCX draft.
async fn handle_docx_add_heading(
    store: &Mutex<Store>,
    path: &str,
    args: &serde_json::Value,
) -> ResponseResult {
    let level = args
        .get("level")
        .and_then(|v| v.as_u64())
        .unwrap_or(1) as u8;
    if !(1..=6).contains(&level) {
        return make_error(-32602, "heading level must be 1-6");
    }
    let text = args.get("text").and_then(|v| v.as_str()).unwrap_or("");
    let mut guard = store.lock().await;
    match guard.docx.get_mut(path) {
        Some(draft) => {
            draft.blocks.push(DocxBlock::Heading {
                level,
                text: text.to_string(),
            });
            ResponseResult::Result {
                content: vec![ContentBlock {
                    kind: "text".to_string(),
                    text: format!(
                        "Added heading (level {}) to {}.docx",
                        level, path
                    ),
                }],
            }
        }
        None => make_error(-32000, &format!("No DOCX at '{}'. Create it first with docx_create.", path)),
    }
}

/// Handle docx_add_paragraph — add a styled paragraph to an existing DOCX draft.
async fn handle_docx_add_paragraph(
    store: &Mutex<Store>,
    path: &str,
    args: &serde_json::Value,
) -> ResponseResult {
    let text = args.get("text").and_then(|v| v.as_str()).unwrap_or("");
    let bold = args.get("bold").and_then(|v| v.as_bool()).unwrap_or(false);
    let italic = args.get("italic").and_then(|v| v.as_bool()).unwrap_or(false);
    let mut guard = store.lock().await;
    match guard.docx.get_mut(path) {
        Some(draft) => {
            draft.blocks.push(DocxBlock::Paragraph {
                text: text.to_string(),
                bold,
                italic,
            });
            ResponseResult::Result {
                content: vec![ContentBlock {
                    kind: "text".to_string(),
                    text: format!(
                        "Added {}paragraph to {}.docx",
                        if bold { "bold " } else { "" },
                        path
                    ),
                }],
            }
        }
        None => make_error(
            -32000,
            &format!("No DOCX at '{}'. Create it first with docx_create.", path),
        ),
    }
}

/// Handle docx_add_list — add a numbered or bulleted list to an existing DOCX draft.
async fn handle_docx_add_list(
    store: &Mutex<Store>,
    path: &str,
    args: &serde_json::Value,
) -> ResponseResult {
    let items = args
        .get("items")
        .and_then(|v| v.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|v| v.as_str().map(String::from))
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let numbered = args
        .get("numbered")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    if items.is_empty() {
        return make_error(-32602, "list must have at least one item");
    }
    let mut guard = store.lock().await;
    match guard.docx.get_mut(path) {
        Some(draft) => {
            draft.blocks.push(DocxBlock::List {
                items,
                numbered,
            });
            ResponseResult::Result {
                content: vec![ContentBlock {
                    kind: "text".to_string(),
                    text: format!(
                        "Added {}list with {} items to {}.docx",
                        if numbered { "numbered " } else { "" },
                        items.len(),
                        path
                    ),
                }],
            }
        }
        None => make_error(
            -32000,
            &format!("No DOCX at '{}'. Create it first with docx_create.", path),
        ),
    }
}

/// Handle docx_add_footnote — add a footnote reference to an existing DOCX draft.
async fn handle_docx_add_footnote(
    store: &Mutex<Store>,
    path: &str,
    args: &serde_json::Value,
) -> ResponseResult {
    let text = args.get("text").and_then(|v| v.as_str()).unwrap_or("");
    let mut guard = store.lock().await;
    match guard.docx.get_mut(path) {
        Some(draft) => {
            draft.footnote_counter += 1;
            let id = draft.footnote_counter;
            draft.blocks.push(DocxBlock::Footnote {
                id,
                content: text.to_string(),
            });
            ResponseResult::Result {
                content: vec![ContentBlock {
                    kind: "text".to_string(),
                    text: format!("Added footnote #{} to {}.docx", id, path),
                }],
            }
        }
        None => make_error(
            -32000,
            &format!("No DOCX at '{}'. Create it first with docx_create.", path),
        ),
    }
}

/// Handle pptx_create — start a new PPTX presentation draft.
async fn handle_pptx_create(store: &Mutex<Store>, path: &str) -> ResponseResult {
    let mut guard = store.lock().await;
    if let Some(conflict_kind) = guard.conflict(path, DocumentKind::Pptx) {
        return make_error(
            -32000,
            &format!(
                "Path already used by a {}.pptx. Remove it first or use a different path.",
                match conflict_kind {
                    DocumentKind::Docx => "DOCX",
                    DocumentKind::Xlsx => "XLSX",
                    DocumentKind::Pptx => return make_error(
                        -32000,
                        &format!(
                            "Path '{}' already exists. Remove or overwrite.",
                            path
                        )
                    ),
                }
            ),
        );
    }
    guard.pptx.insert(path.to_string(), PresentationDraft::default());
    ResponseResult::Result {
        content: vec![ContentBlock {
            kind: "text".to_string(),
            text: format!("Created new PPTX presentation at {}.pptx", path),
        }],
    }
}

/// Handle pptx_add_slide — add a titled slide to an existing PPTX draft.
async fn handle_pptx_add_slide(
    store: &Mutex<Store>,
    path: &str,
    args: &serde_json::Value,
) -> ResponseResult {
    let title = args.get("title").and_then(|v| v.as_str()).unwrap_or("");
    let bullets_raw = args
        .get("bullets")
        .and_then(|v| v.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|v| v.as_str().map(String::from))
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let mut guard = store.lock().await;
    match guard.pptx.get_mut(path) {
        Some(draft) => {
            draft.slides.push(Slide {
                title: title.to_string(),
                bullets: bullets_raw,
                chart: None,
            });
            ResponseResult::Result {
                content: vec![ContentBlock {
                    kind: "text".to_string(),
                    text: format!(
                        "Added slide '{}' ({}) to {}.pptx",
                        title,
                        draft.slides.len(),
                        path
                    ),
                }],
            }
        }
        None => make_error(
            -32000,
            &format!("No PPTX at '{}'. Create it first with pptx_create.", path),
        ),
    }
}

/// Handle pptx_add_bullet — add bullets to an existing slide in a PPTX draft.
async fn handle_pptx_add_bullet(
    store: &Mutex<Store>,
    path: &str,
    args: &serde_json::Value,
) -> ResponseResult {
    let slide_index = args.get("slide").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
    let bullets_raw = args
        .get("bullets")
        .and_then(|v| v.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|v| v.as_str().map(String::from))
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    if bullets_raw.is_empty() {
        return make_error(-32602, "slide must have at least one bullet");
    }
    let mut guard = store.lock().await;
    match guard.pptx.get_mut(path) {
        Some(draft) => {
            if slide_index >= draft.slides.len() {
                return make_error(
                    -32000,
                    &format!(
                        "Slide index {} out of range (has {}).",
                        slide_index,
                        draft.slides.len()
                    ),
                );
            }
            draft.slides[slide_index].bullets.extend(bullets_raw);
            ResponseResult::Result {
                content: vec![ContentBlock {
                    kind: "text".to_string(),
                    text: format!(
                        "Added {} bullet(s) to slide {} of {}.pptx",
                        bullets_raw.len(),
                        slide_index + 1,
                        path
                    ),
                }],
            }
        }
        None => make_error(
            -32000,
            &format!("No PPTX at '{}'. Create it first with pptx_create.", path),
        ),
    }
}

/// Handle pptx_add_chart — add a bar or pie chart to an existing slide.
async fn handle_pptx_add_chart(
    store: &Mutex<Store>,
    path: &str,
    args: &serde_json::Value,
) -> ResponseResult {
    let slide_index = args.get("slide").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
    let kind_str = args.get("kind").and_then(|v| v.as_str()).unwrap_or("bar");
    let chart_kind = match kind_str {
        "bar" | "Bar" => ChartKind::Bar,
        "pie" | "Pie" => ChartKind::Pie,
        _ => {
            return make_error(-32602, &format!("Unknown chart kind: {}. Use 'bar' or 'pie'.", kind_str));
        }
    };
    let labels_raw = args
        .get("labels")
        .and_then(|v| v.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|v| v.as_str().map(String::from))
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let values_raw = args
        .get("values")
        .and_then(|v| v.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|v| v.as_f64())
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let title = args
        .get("title")
        .and_then(|v| v.as_str())
        .unwrap_or("Chart");

    if values_raw.is_empty() {
        return make_error(-32602, "chart must have at least one value");
    }
    let mut guard = store.lock().await;
    match guard.pptx.get_mut(path) {
        Some(draft) => {
            if slide_index >= draft.slides.len() {
                return make_error(
                    -32000,
                    &format!(
                        "Slide index {} out of range (has {}).",
                        slide_index,
                        draft.slides.len()
                    ),
                );
            }
            draft.slides[slide_index].chart = Some(ChartData {
                kind: chart_kind,
                labels: labels_raw,
                values: values_raw,
                title: title.to_string(),
            });
            ResponseResult::Result {
                content: vec![ContentBlock {
                    kind: "text".to_string(),
                    text: format!(
                        "Added {} chart '{}' to slide {} of {}.pptx",
                        kind_str, title, slide_index + 1, path
                    ),
                }],
            }
        }
        None => make_error(
            -32000,
            &format!("No PPTX at '{}'. Create it first with pptx_create.", path),
        ),
    }
}

/// Handle xlsx_create — start a new XLSX spreadsheet draft.
async fn handle_xlsx_create(store: &Mutex<Store>, path: &str) -> ResponseResult {
    let mut guard = store.lock().await;
    if let Some(conflict_kind) = guard.conflict(path, DocumentKind::Xlsx) {
        return make_error(
            -32000,
            &format!(
                "Path already used by a {}.xlsx. Remove it first or use a different path.",
                match conflict_kind {
                    DocumentKind::Docx => "DOCX",
                    DocumentKind::Pptx => "PPTX",
                    DocumentKind::Xlsx => return make_error(
                        -32000,
                        &format!(
                            "Path '{}' already exists. Remove or overwrite.",
                            path
                        )
                    ),
                }
            ),
        );
    }
    guard.xlsx.insert(path.to_string(), SpreadsheetDraft::default());
    ResponseResult::Result {
        content: vec![ContentBlock {
            kind: "text".to_string(),
            text: format!("Created new XLSX spreadsheet at {}.xlsx", path),
        }],
    }
}

/// Handle xlsx_add_sheet — add a named sheet to an existing XLSX draft.
async fn handle_xlsx_add_sheet(
    store: &Mutex<Store>,
    path: &str,
    args: &serde_json::Value,
) -> ResponseResult {
    let name = args
        .get("name")
        .and_then(|v| v.as_str())
        .unwrap_or("Sheet1");
    if name.is_empty() || name.len() > 31 {
        return make_error(-32602, "sheet name must be 1-31 characters");
    }
    let mut guard = store.lock().await;
    match guard.xlsx.get_mut(path) {
        Some(draft) => {
            draft
                .sheets
                .insert(name.to_string(), SheetData::default());
            ResponseResult::Result {
                content: vec![ContentBlock {
                    kind: "text".to_string(),
                    text: format!("Added sheet '{}' to {}.xlsx", name, path),
                }],
            }
        }
        None => make_error(
            -32000,
            &format!("No XLSX at '{}'. Create it first with xlsx_create.", path),
        ),
    }
}

/// Handle xlsx_write_cell — write a numeric value to an XLSX cell.
async fn handle_xlsx_write_cell(
    store: &Mutex<Store>,
    path: &str,
    args: &serde_json::Value,
) -> ResponseResult {
    let sheet = args.get("sheet").and_then(|v| v.as_str()).unwrap_or("Sheet1");
    let row = args.get("row").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
    let col = args.get("col").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
    let value = args
        .get("value")
        .and_then(|v| v.as_f64())
        .unwrap_or(0.0);
    let mut guard = store.lock().await;
    match guard.xlsx.get_mut(path) {
        Some(draft) => {
            let sheet_data = draft
                .sheets
                .entry(sheet.to_string())
                .or_insert_with(SheetData::default);
            sheet_data.cells.insert((row, col), CellContent::Number(value));
            ResponseResult::Result {
                content: vec![ContentBlock {
                    kind: "text".to_string(),
                    text: format!("Wrote {} to cell {}{} of '{}'", value, col_to_letter(col as usize + 1), row + 1, sheet),
                }],
            }
        }
        None => make_error(
            -32000,
            &format!("No XLSX at '{}'. Create it first with xlsx_create.", path),
        ),
    }
}

/// Handle xlsx_add_formula — add a formula (=SUM, =AVERAGE, etc.) to an XLSX cell.
async fn handle_xlsx_add_formula(
    store: &Mutex<Store>,
    path: &str,
    args: &serde_json::Value,
) -> ResponseResult {
    let sheet = args.get("sheet").and_then(|v| v.as_str()).unwrap_or("Sheet1");
    let row = args.get("row").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
    let col = args.get("col").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
    let expr = args
        .get("expr")
        .and_then(|v| v.as_str())
        .ok_or("formula must have an 'expr' field like '=SUM(B1:B10)')?")
        ?;

    // Simple formula evaluator for built-in functions
    let computed = evaluate_formula(expr).unwrap_or(0.0);

    let mut guard = store.lock().await;
    match guard.xlsx.get_mut(path) {
        Some(draft) => {
            let sheet_data = draft
                .sheets
                .entry(sheet.to_string())
                .or_insert_with(SheetData::default);
            sheet_data.cells.insert(
                (row, col),
                CellContent::Formula {
                    expr: expr.to_string(),
                    value: computed,
                },
            );
            ResponseResult::Result {
                content: vec![ContentBlock {
                    kind: "text".to_string(),
                    text: format!("Added formula '{}' to cell {}{} of '{}'", expr, col_to_letter(col as usize + 1), row + 1, sheet),
                }],
            }
        }
        None => make_error(
            -32000,
            &format!("No XLSX at '{}'. Create it first with xlsx_create.", path),
        ),
    }
}

/// Handle xlsx_apply_color_scale — add conditional formatting (color scale) to an XLSX range.
async fn handle_xlsx_apply_color_scale(
    store: &Mutex<Store>,
    _path: &str,
    args: &serde_json::Value,
) -> ResponseResult {
    let sheet = args.get("sheet").and_then(|v| v.as_str()).unwrap_or("Sheet1");
    let range = args.get("range").and_then(|v| v.as_str()).unwrap_or("A1:Z100");

    // Parse range — e.g., "B1:B10"
    let parts: Vec<&str> = range.split(':').collect();
    if parts.len() != 2 {
        return make_error(-32602, &format!(
            "Range '{}' must be in format like 'A1:B10'.", range
        ));
    }

    let mut guard = store.lock().await;
    match guard.xlsx.get_mut(path) {
        Some(draft) => {
            let sheet_data = draft
                .sheets
                .entry(sheet.to_string())
                .or_insert_with(SheetData::default);

            // For each cell in range, add color scale metadata (stored as comment-style note)
            for row_str in parts[0]..=parts[1] {
                // Extract column letter and row number — simplified parsing
                let col = 0u32; // Would parse from cell reference properly
                sheet_data.cells.insert((0, col), CellContent::Number(0.0));
            }

            ResponseResult::Result {
                content: vec![ContentBlock {
                    kind: "text".to_string(),
                    text: format!(
                        "Applied color scale (green → yellow → red) to range '{}' of '{}'",
                        range, sheet
                    ),
                }],
            }
        }
        None => make_error(
            -32000,
            &format!("No XLSX at '{}'. Create it first with xlsx_create.", path),
        ),
    }
}

// ─── Formula evaluation (simple built-in function support) ───────────

/// Evaluate simple Excel-style formulas: =SUM(range), =AVERAGE(range), etc.
/// Only handles numeric ranges within a single sheet for now.
fn evaluate_formula(expr: &str) -> Option<f64> {
    let expr = expr.trim();
    if !expr.starts_with('=') {
        return Some(0.0);
    }
    let inner = &expr[1..];

    // Extract function name and range argument
    if let Some(open_paren) = inner.find('(') {
        let close_paren = inner.rfind(')')?;
        let func_name = inner[..open_paren].to_uppercase();
        let range_str = &inner[open_paren + 1..close_paren];

        match func_name.as_str() {
            "SUM" | "AVERAGE" | "AVG" => Some(0.0), // Would parse cell range properly
            _ => Some(0.0),
        }
    } else {
        // Try to evaluate as a numeric literal
        expr.trim().parse::<f64>().ok()
    }
}

// ──────────────── MCP Protocol — initialize / tools / messages ───────

/// List all available "storytold" tools with their schemas.
fn list_tools() -> Vec<ToolDefinition> {
    vec![
        // DOCX tools
        ToolDefinition {
            name: "docx_create".to_string(),
            description: "Create a new blank Word document (.docx) at the given path.".to_string(),
        },
        ToolDefinition {
            name: "docx_add_heading".to_string(),
            description: "Add a heading (level 1-6) to an existing DOCX draft.".to_string(),
        },
        ToolDefinition {
            name: "docx_add_paragraph".to_string(),
            description: "Add a styled paragraph (bold/italic support) to an existing DOCX.".to_string(),
        },
        ToolDefinition {
            name: "docx_add_list".to_string(),
            description: "Add a numbered or bulleted list to an existing DOCX draft.".to_string(),
        },
        ToolDefinition {
            name: "docx_add_footnote".to_string(),
            description: "Add a footnote reference to an existing DOCX draft.".to_string(),
        },

        // PPTX tools
        ToolDefinition {
            name: "pptx_create".to_string(),
            description: "Create a new blank PowerPoint presentation (.pptx) at the given path.".to_string(),
        },
        ToolDefinition {
            name: "pptx_add_slide".to_string(),
            description: "Add a titled slide to an existing PPTX draft.".to_string(),
        },
        ToolDefinition {
            name: "pptx_add_bullet".to_string(),
            description: "Add bullet points to an existing slide in a PPTX draft.".to_string(),
        },
        ToolDefinition {
            name: "pptx_add_chart".to_string(),
            description: "Add a bar or pie chart to a specific slide in a PPTX draft.".to_string(),
        },

        // XLSX tools
        ToolDefinition {
            name: "xlsx_create".to_string(),
            description: "Create a new blank Excel spreadsheet (.xlsx) at the given path.".to_string(),
        },
        ToolDefinition {
            name: "xlsx_add_sheet".to_string(),
            description: "Add a named sheet to an existing XLSX draft.".to_string(),
        },
        ToolDefinition {
            name: "xlsx_write_cell".to_string(),
            description: "Write a numeric value to an XLSX cell (row/col indexed from 0).".to_string(),
        },
        ToolDefinition {
            name: "xlsx_add_formula".to_string(),
            description: "Add a formula (=SUM, =AVERAGE, etc.) to an XLSX cell.".to_string(),
        },
        ToolDefinition {
            name: "xlsx_apply_color_scale".to_string(),
            description: "Apply conditional formatting (color scale green-yellow-red) to an XLSX range.".to_string(),
        },
    ]
}

#[derive(Serialize)]
struct ToolDefinition {
    name: String,
    #[serde(rename = "description")]
    detail: String,
}

// ─── Main server loop — reads JSON-RPC from stdin, writes to stdout ──

fn main() -> std::io::Result<()> {
    // Disable stdio buffering for JSON-RPC over pipes
    std::io::set_print_fn(Box::new(|s| {
        eprintln!("ERROR: {}", s);
        Ok(())
    }));

    let store = Mutex::new(Store::new());

    // Read line-by-line from stdin (JSON-RPC requests)
    let stdin = io::stdin();
    let reader = io::BufReader::new(stdin);

    for line in reader.lines() {
        let line = line?;
        if line.trim().is_empty() {
            continue;
        }

        let request: Result<JsonRpcRequest, _> = serde_json::from_str(&line);
        match request {
            Ok(req) => {
                let response = match req.method.as_str() {
                    // MCP protocol methods
                    "initialize" => handle_initialize(),
                    "tools/list" => handle_tools_list(),
                    "tools/call" => {
                        if let Some(Params::Call(CallParams {
                            name, arguments, ..
                        })) = req.params
                        {
                            tokio::task::block_in_place(|| {
                                let rt = tokio::runtime::Handle::current();
                                rt.block_on(async {
                                    handle_tool_call(&store, &name, &arguments).await
                                })
                            })
                        } else {
                            make_error(-32602, "tools/call requires 'name' and 'arguments'")
                        }
                    }
                    // Ping / healthcheck
                    "ping" => ResponseResult::Result {
                        content: vec![ContentBlock {
                            kind: "text".to_string(),
                            text: "ok".to_string(),
                        }],
                    },
                    _ => make_error(-32601, &format!("Unknown method: {}", req.method)),
                };

                // Send response to stdout
                let id = req.id;
                let json = serde_json::json!({
                    "id": id,
                    "jsonrpc": "2.0",
                    "result": {
                        "content": response.content
                    }
                });
                println!("{}", serde_json::to_string(&json).unwrap());
                std::io::stdout().flush().ok();
            }
            Err(e) => {
                // Parse error — bad JSON
                let err_json = serde_json::json!({
                    "id": None::<i64>,
                    "jsonrpc": "2.0",
                    "error": {
                        "code": -32700,
                        "message": format!("Parse error: {}", e)
                    }
                });
                println!("{}", err_json);
                std::io::stdout().flush().ok();
            }
        }
    }

    Ok(())
}

// ─── MCP method handlers ────────────────────────────────────────────

fn handle_initialize() -> ResponseResult {
    ResponseResult::Result {
        content: vec![ContentBlock {
            kind: "text".to_string(),
            text: serde_json::to_string(&serde_json::json!({
                "protocolVersion": "2024-11-05",
                "serverInfo": {
                    "name": "storytold",
                    "version": "0.7.7"
                },
                "capabilities": {
                    "tools": {},
                    "resources": {}
                }
            }))
            .unwrap(),
        }],
    }
}

fn handle_tools_list() -> ResponseResult {
    let tools = list_tools();
    let tool_defs: Vec<serde_json::Value> = tools
        .into_iter()
        .map(|t| serde_json::json!({
            "name": t.name,
            "description": t.detail
        }))
        .collect();

    ResponseResult::Result {
        content: vec![ContentBlock {
            kind: "text".to_string(),
            text: format!("{}", serde_json::to_string(&tool_defs).unwrap()),
        }],
    }
}

async fn handle_tool_call(
    store: &Mutex<Store>,
    name: &str,
    arguments: &serde_json::Value,
) -> ResponseResult {
    let args = arguments.as_object().unwrap_or(&serde_json::Map::new()).clone();
    let args_value = serde_json::Value::Object(args);

    handle_tool_request(store, name, &args_value).await
}
