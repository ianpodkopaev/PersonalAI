/// Example — build a complete budget report across all three formats.
///
/// Demonstrates the full storytold API surface in a single program.

fn main() {
    // DOCX: Create and populate a Word document draft.
    let mut doc = crate::docx::docx_new();
    crate::docx::docx_add_heading(&mut doc, 1, "2024 Budget Report");
    crate::docx::docx_add_paragraph(
        &mut doc,
        "Executive summary of the fiscal year.",
        false,
        true,
    );
    crate::docx::docx_add_list(
        &mut doc,
        &[
            "Revenue exceeded projections by 15%",
            "Operating costs reduced",
            "Net margin improved",
        ],
        true,
    );

    println!("DOCX draft: {} blocks", doc.blocks.len());

    // PPTX: Create a two-slide presentation with a chart.
    let mut slides = crate::pptx::pptx_new();
    crate::pptx::pptx_add_slide(&mut slides, "Q1 Results", &["Revenue up 15%", "Costs stable"]);
    crate::pptx::pptx_add_slide(
        &mut slides,
        "Q2 Outlook",
        &["New product launch", "Marketing expansion"],
    );
    crate::pptx::pptx_add_chart(
        &mut slides,
        0,
        crate::pptx::ChartKind::Bar,
        "Quarterly Revenue",
        &["Q1", "Q2", "Q3", "Q4"],
        &[1.2, 1.5, 1.8, 2.1],
    );

    println!(
        "PPTX draft: {} slides, chart on slide 1",
        slides.slides.len()
    );

    // XLSX: Create a budget spreadsheet with formulas.
    let mut budget = crate::xlsx::xlsx_new();
    crate::xlsx::xlsx_add_sheet(&mut budget, "Budget");
    crate::xlsx::xlsx_write_text(&mut budget, "Budget", 0, 0, "Category");
    crate::xlsx::xlsx_write_text(&mut budget, "Budget", 0, 1, "Amount");
    crate::xlsx::xlsx_write_text(&mut budget, "Budget", 1, 0, "Revenue");
    crate::xlsx::xlsx_write_cell(&mut budget, "Budget", 1, 1, 50_000.0);
    crate::xlsx::xlsx_write_text(&mut budget, "Budget", 2, 0, "Expenses");
    crate::xlsx::xlsx_write_cell(&mut budget, "Budget", 2, 1, 35_000.0);
    crate::xlsx::xlsx_add_formula(&mut budget, "Budget", 3, 1, "=SUM(B2:B3)");

    println!(
        "XLSX draft: {} sheets, {} cells",
        budget.sheets.len(),
        budget.sheets["Budget"].cells.len()
    );

    println!("\n=== storytold demo complete ===");
}
