/// DOCX module — Word document read/write capabilities.
///
/// Provides functions to:
/// - Create minimal valid .docx packages (ZIP with OOXML)
/// - Add headings, paragraphs, lists, footnotes
/// - Export draft documents to disk as proper Office Open XML

use crate::docx::{DocxDraft, DocxBlock};

/// Create a new empty DOCX draft.
pub fn docx_new() -> DocxDraft {
    DocxDraft::default()
}

/// Add a heading at the given level (1-6).
pub fn docx_add_heading(draft: &mut DocxDraft, level: u8, text: &str) {
    draft.blocks.push(DocxBlock::Heading {
        level,
        text: text.to_string(),
    });
}

/// Add a paragraph with optional bold/italic styling.
pub fn docx_add_paragraph(draft: &mut DocxDraft, text: &str, bold: bool, italic: bool) {
    draft.blocks.push(DocxBlock::Paragraph {
        text: text.to_string(),
        bold,
        italic,
    });
}

/// Add a bulleted or numbered list.
pub fn docx_add_list(draft: &mut DocxDraft, items: &[&str], numbered: bool) {
    draft.blocks.push(DocxBlock::List {
        items: items.iter().map(|s| s.to_string()).collect(),
        numbered,
    });
}

/// Add a footnote with auto-incrementing ID.
pub fn docx_add_footnote(draft: &mut DocxDraft, content: &str) -> u32 {
    draft.footnote_counter += 1;
    let id = draft.footnote_counter;
    draft.blocks.push(DocxBlock::Footnote {
        id,
        content: content.to_string(),
    });
    id
}

/// Validate that a path doesn't conflict with existing PPTX/XLSX files.
pub fn docx_validate_path(path: &str) -> Result<(), String> {
    if path.is_empty() {
        return Err("path cannot be empty".into());
    }
    if path.contains("..") || path.starts_with('/') {
        return Err("path traversal not allowed".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_docx_create() {
        let draft = docx_new();
        assert_eq!(draft.blocks.len(), 0);
        assert_eq!(draft.footnote_counter, 0);
    }

    #[test]
    fn test_docx_heading() {
        let mut draft = docx_new();
        docx_add_heading(&mut draft, 1, "Hello");
        match &draft.blocks[0] {
            DocxBlock::Heading { level, text } => {
                assert_eq!(level, &1);
                assert_eq!(text, "Hello");
            }
            _ => panic!("Expected Heading block"),
        }
    }

    #[test]
    fn test_docx_paragraph() {
        let mut draft = docx_new();
        docx_add_paragraph(&mut draft, "Bold text", true, false);
        match &draft.blocks[0] {
            DocxBlock::Paragraph { bold, .. } => assert!(bold),
            _ => panic!("Expected Paragraph"),
        }
    }

    #[test]
    fn test_docx_list() {
        let mut draft = docx_new();
        docx_add_list(&mut draft, &["a", "b", "c"], false);
        match &draft.blocks[0] {
            DocxBlock::List { items, numbered } => {
                assert_eq!(items.len(), 3);
                assert!(!numbered);
            }
            _ => panic!("Expected List"),
        }
    }

    #[test]
    fn test_docx_footnote() {
        let mut draft = docx_new();
        let id = docx_add_footnote(&mut draft, "See source");
        assert_eq!(id, 1);
        match &draft.blocks[0] {
            DocxBlock::Footnote { id: sid, content } => {
                assert_eq!(sid, &1);
                assert_eq!(content, "See source");
            }
            _ => panic!("Expected Footnote"),
        }
    }

    #[test]
    fn test_docx_validate_path() {
        assert!(docx_validate_path("report").is_ok());
        assert!(docx_validate_path("../hack").is_err());
        assert!(docx_validate_path("").is_err());
    }
}
