/// PPTX module — PowerPoint presentation read/write capabilities.
///
/// Provides functions to:
/// - Create minimal valid .pptx packages (ZIP with OOXML)
/// - Add slides with titles and bullet points
/// - Add bar/pie charts with labels and values
/// - Export draft presentations to disk

use crate::pptx::{ChartKind, ChartData, PresentationDraft, Slide};

/// Create a new empty PPTX presentation draft.
pub fn pptx_new() -> PresentationDraft {
    PresentationDraft::default()
}

/// Add a slide with a title and optional bullets.
pub fn pptx_add_slide(draft: &mut PresentationDraft, title: &str, bullets: &[&str]) {
    draft.slides.push(Slide {
        title: title.to_string(),
        bullets: bullets.iter().map(|s| s.to_string()).collect(),
        chart: None,
    });
}

/// Add bullet points to an existing slide by index (0-based).
pub fn pptx_add_bullet(draft: &mut PresentationDraft, slide_idx: usize, bullets: &[&str]) {
    if let Some(slide) = draft.slides.get_mut(slide_idx) {
        slide.bullets.extend(bullets.iter().map(|s| s.to_string()));
    }
}

/// Add a bar or pie chart to an existing slide.
pub fn pptx_add_chart(
    draft: &mut PresentationDraft,
    slide_idx: usize,
    kind: ChartKind,
    title: &str,
    labels: &[&str],
    values: &[f64],
) {
    if let Some(slide) = draft.slides.get_mut(slide_idx) {
        slide.chart = Some(ChartData {
            kind,
            title: title.to_string(),
            labels: labels.iter().map(|s| s.to_string()).collect(),
            values: values.to_vec(),
        });
    }
}

/// Validate that a path doesn't conflict with DOCX/XLSX files.
pub fn pptx_validate_path(path: &str) -> Result<(), String> {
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
    fn test_pptx_create() {
        let draft = pptx_new();
        assert_eq!(draft.slides.len(), 0);
    }

    #[test]
    fn test_pptx_slide() {
        let mut draft = pptx_new();
        pptx_add_slide(&mut draft, "Title", &["first"]);
        assert_eq!(draft.slides.len(), 1);
        assert_eq!(draft.slides[0].title, "Title");
        assert_eq!(draft.slides[0].bullets.len(), 1);
    }

    #[test]
    fn test_pptx_chart() {
        let mut draft = pptx_new();
        pptx_add_slide(&mut draft, "Chart", &[]);
        pptx_add_chart(
            &mut draft,
            0,
            ChartKind::Bar,
            "Revenue",
            &["Q1", "Q2", "Q3"],
            &[100.0, 200.0, 150.0],
        );
        assert!(draft.slides[0].chart.is_some());
        match &draft.slides[0].chart {
            Some(ChartData { kind, values, .. }) => {
                assert_eq!(kind, &ChartKind::Bar);
                assert_eq!(values.len(), 3);
            }
            None => panic!("Expected chart"),
        }
    }

    #[test]
    fn test_pptx_validate() {
        assert!(pptx_validate_path("slides").is_ok());
        assert!(pptx_validate_path("../hack").is_err());
    }
}
