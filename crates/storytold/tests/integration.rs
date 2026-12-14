/// Integration tests — validate end-to-end document creation across all three formats.
/// These run after unit tests and exercise the full API surface.

mod docx;
mod pptx;
mod xlsx;

#[test]
fn test_docx_full_pipeline() {
    let mut draft = docx::docx_new();
    docx::docx_add_heading(&mut draft, 1, "Title");
    docx::docx_add_paragraph(&mut draft, "Body", false, false);
    docx::docx_add_list(&mut draft, &["a", "b"], true);

    assert_eq!(draft.blocks.len(), 3);
    match &draft.blocks[0] {
        docx::DocxBlock::Heading { level, .. } => assert_eq!(*level, 1),
        _ => panic!("Expected heading"),
    }
}

#[test]
fn test_pptx_full_pipeline() {
    let mut draft = pptx::pptx_new();
    pptx::pptx_add_slide(&mut draft, "Slide 1", &["bullet 1"]);
    pptx::pptx_add_bullet(&mut draft, 0, &["extra bullet"]);
    pptx::pptx_add_chart(
        &mut draft,
        0,
        pptx::ChartKind::Pie,
        "Sales",
        &["A", "B"],
        &[40.0, 60.0],
    );

    assert_eq!(draft.slides.len(), 1);
    assert!(draft.slides[0].bullets.len() >= 2);
    assert!(draft.slides[0].chart.is_some());
}

#[test]
fn test_xlsx_full_pipeline() {
    let mut draft = xlsx::xlsx_new();
    xlsx::xlsx_add_sheet(&mut draft, "Sheet1");
    xlsx::xlsx_write_cell(&mut draft, "Sheet1", 0, 0, 10.0);
    xlsx::xlsx_write_cell(&mut draft, "Sheet1", 0, 1, 20.0);
    xlsx::xlsx_add_formula(&mut draft, "Sheet1", 1, 0, "=SUM(A1:B1)");

    assert_eq!(draft.sheets.len(), 1);
    let sheet = draft.sheets.get("Sheet1").unwrap();
    assert!(sheet.cells.contains_key(&(0, 0)));
    assert!(sheet.cells.contains_key(&(1, 0)));
}

#[test]
fn test_path_validation() {
    assert!(docx::docx_validate_path("report.docx").is_ok());
    assert!(pptx::pptx_validate_path("slides.pptx").is_ok());
    assert!(xlsx::xlsx_validate_path("budget.xlsx").is_ok());

    // All three reject path traversal
    assert!(docx::docx_validate_path("../hack").is_err());
    assert!(pptx::pptx_validate_path("/absolute").is_err());
    assert!(xlsx::xlsx_validate_path("../../etc").is_err());
}
