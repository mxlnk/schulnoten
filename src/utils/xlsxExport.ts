import { downloadBlob } from './download';
import type { SchoolClass, Subject } from '../types';
import {
  calculateCategoryAverage,
  calculateFinalGrade,
  formatFinalGrade,
  getGrade,
} from './gradeCalculations';
import { buildXlsx, cellRef, columnName, sanitizeSheetName, type Cell, type Sheet } from './xlsx';

/*
 * Excel export with live formulas: averages and the final grade are formulas
 * over the grade and weight cells, so the teacher can correct a grade or
 * weight in Excel and everything recalculates. The formulas mirror
 * gradeCalculations.ts (verified against Excel and Numbers recalculation):
 *
 * - Category average: weighted mean of the grades that exist. Empty grade
 *   cells count towards neither the sum nor the total weight:
 *     SUMPRODUCT(grades, weights) / SUMIF(grades, ">0", weights)
 *   (grades are 1–6, so ">0" selects exactly the cells holding a grade).
 * - Final grade: weighted mean of the category averages that exist. The
 *   average columns are not adjacent, so the formula lists each category.
 * - Grade text ("2-", "2-3", "3+"): formatFinalGrade's eighth boundaries.
 *   Caveat: when the exact grade lies on a boundary (e.g. 2.625) the double
 *   in JS can land one bit below it, while Excel and Numbers round to 15
 *   digits before comparing. The numbers agree; the text can then differ by
 *   one step (app "2-3", spreadsheet "3+").
 *
 * IFERROR(…, "") turns "no grades at all" (0/0) into an empty cell, like the
 * app's "-". Averages are not rounded in the formulas, only displayed with two
 * decimals, because the app also computes the final grade from unrounded
 * averages.
 *
 * Layout (rows 1–3 are headers, students start in row 4):
 *   row 1  category names, merged over their exam and average columns
 *   row 2  weights: exam weights above exams, category weight above "Ø"
 *   row 3  exam names, "Ø <category>", "Schnitt", "Note"
 */

const HEADER_ROWS = 3;
const WEIGHT_ROW = 1; // zero-based index of row 2

interface CategoryColumns {
  examColumns: number[]; // contiguous, possibly empty
  averageColumn: number;
}

/** Weighted mean of the grades in `examColumns`, ignoring empty cells. */
function categoryAverageFormula(row: number, examColumns: number[]): string {
  const first = columnName(examColumns[0]);
  const last = columnName(examColumns[examColumns.length - 1]);
  const r = row + 1;
  const w = WEIGHT_ROW + 1;
  const grades = `${first}${r}:${last}${r}`;
  const weights = `${first}$${w}:${last}$${w}`;
  return `IFERROR(SUMPRODUCT(${grades},${weights})/SUMIF(${grades},">0",${weights}),"")`;
}

/** Weighted mean of the category averages, ignoring empty ones. */
function finalGradeFormula(row: number, categories: CategoryColumns[]): string {
  const terms = categories.map(({ averageColumn }) => {
    const avg = cellRef(row, averageColumn);
    const weight = `${columnName(averageColumn)}$${WEIGHT_ROW + 1}`;
    return {
      sum: `IF(ISNUMBER(${avg}),${avg}*${weight},0)`,
      weight: `IF(ISNUMBER(${avg}),${weight},0)`,
    };
  });
  const sum = terms.map((t) => t.sum).join('+');
  const totalWeight = terms.map((t) => t.weight).join('+');
  return `IFERROR((${sum})/(${totalWeight}),"")`;
}

/** formatFinalGrade as a formula: 2.0 → "2", 2.25 → "2-", 2.5 → "2-3", 2.75 → "3+". */
function gradeTextFormula(finalRef: string): string {
  const decimal = `${finalRef}-INT(${finalRef})`;
  // FIXED(n,0) converts to text explicitly. A plain INT(…)&"" works in Excel,
  // but Numbers carries the "0.00" format of the referenced cell into the
  // concatenation and would show "2,00" instead of "2".
  const base = `FIXED(INT(${finalRef}),0)`;
  const next = `FIXED(INT(${finalRef})+1,0)`;
  return (
    `IF(ISNUMBER(${finalRef}),` +
    `IF(${decimal}<0.125,${base},` +
    `IF(${decimal}<0.375,${base}&"-",` +
    `IF(${decimal}<0.625,${base}&"-"&${next},` +
    `IF(${decimal}<0.875,${next}&"+",` +
    `${next})))),"")`
  );
}

/** Excel's column width unit is roughly one character of the default font. */
function widthFor(texts: string[], min: number, max: number): number {
  const longest = Math.max(0, ...texts.map((t) => t.length));
  return Math.min(max, Math.max(min, longest + 2));
}

/** Builds the sheet for one subject; exported separately for testing. */
export function buildSubjectSheet(schoolClass: SchoolClass, subject: Subject): Sheet {
  const students = schoolClass.students;
  const rows: Cell[][] = Array.from({ length: HEADER_ROWS + students.length }, () => []);
  const columnWidths: number[] = [];
  const merges: string[] = [];

  rows[0][0] = { value: 'Kategorie', style: 'headerLeft' };
  rows[1][0] = { value: 'Gewichtung', style: 'weightLeft' };
  rows[2][0] = { value: 'Schüler', style: 'headerLeft' };
  columnWidths[0] = widthFor(
    students.map((s) => `${s.lastName}, ${s.firstName}`),
    12,
    40
  );

  // Header columns per category: its exams, then its average.
  const categoryColumns: CategoryColumns[] = [];
  let col = 1;
  for (const category of subject.categories) {
    const exams = subject.exams.filter((e) => e.categoryId === category.id);
    const examColumns = exams.map((_, i) => col + i);
    const averageColumn = col + exams.length;
    categoryColumns.push({ examColumns, averageColumn });

    exams.forEach((exam, i) => {
      const c = examColumns[i];
      rows[0][c] = { style: 'header' };
      rows[1][c] = { value: exam.weight, style: 'weight' };
      rows[2][c] = { value: exam.name, style: 'header' };
      columnWidths[c] = widthFor([exam.name], 8, 24);
    });

    const averageTitle = `Ø ${category.name}`;
    rows[0][averageColumn] = { style: 'header' };
    rows[1][averageColumn] = { value: category.weight, style: 'weight' };
    rows[2][averageColumn] = { value: averageTitle, style: 'header' };
    columnWidths[averageColumn] = widthFor([averageTitle], 8, 24);

    rows[0][col] = { value: category.name, style: 'header' };
    if (averageColumn > col) {
      merges.push(`${cellRef(0, col)}:${cellRef(0, averageColumn)}`);
    }
    col = averageColumn + 1;
  }

  const finalColumn = col;
  const textColumn = col + 1;
  rows[0][finalColumn] = { value: 'Gesamtnote', style: 'header' };
  rows[0][textColumn] = { style: 'header' };
  merges.push(`${cellRef(0, finalColumn)}:${cellRef(0, textColumn)}`);
  rows[1][finalColumn] = { style: 'weight' };
  rows[1][textColumn] = { style: 'weight' };
  rows[2][finalColumn] = { value: 'Schnitt', style: 'header' };
  rows[2][textColumn] = { value: 'Note', style: 'header' };
  columnWidths[finalColumn] = 10;
  columnWidths[textColumn] = 8;

  // One row per student. Cached values come from the app's own calculation.
  students.forEach((student, i) => {
    const r = HEADER_ROWS + i;
    const row = rows[r];
    row[0] = { value: `${student.lastName}, ${student.firstName}` };

    subject.categories.forEach((category, k) => {
      const { examColumns, averageColumn } = categoryColumns[k];
      const exams = subject.exams.filter((e) => e.categoryId === category.id);
      exams.forEach((exam, j) => {
        const grade = getGrade(subject.grades, student.id, exam.id);
        row[examColumns[j]] = { value: grade ?? undefined, style: 'grade' };
      });

      if (examColumns.length === 0) {
        // No exams yet: nothing to average, so the cell stays empty and the
        // final grade formula skips this category (as the app does).
        row[averageColumn] = { style: 'average' };
        return;
      }
      row[averageColumn] = {
        formula: categoryAverageFormula(r, examColumns),
        value: calculateCategoryAverage(subject, student.id, category.id) ?? '',
        style: 'average',
      };
    });

    if (categoryColumns.length === 0) {
      row[finalColumn] = { style: 'final' };
      row[textColumn] = { style: 'finalText' };
      return;
    }
    const finalGrade = calculateFinalGrade(subject, student.id);
    row[finalColumn] = {
      formula: finalGradeFormula(r, categoryColumns),
      value: finalGrade ?? '',
      style: 'final',
    };
    row[textColumn] = {
      formula: gradeTextFormula(cellRef(r, finalColumn)),
      value: finalGrade === null ? '' : formatFinalGrade(finalGrade),
      style: 'finalText',
    };
  });

  // Reject invalid input in Excel the same way the app does: grades 1–6,
  // weights > 0. Without this, a typo like "2-" would be silently ignored.
  const validations: Sheet['validations'] = [];
  const examColumnsAll = categoryColumns.flatMap((c) => c.examColumns);
  if (students.length > 0 && examColumnsAll.length > 0) {
    const firstRow = HEADER_ROWS + 1;
    const lastRow = HEADER_ROWS + students.length;
    validations.push({
      sqref: examColumnsAll
        .map((c) => `${columnName(c)}${firstRow}:${columnName(c)}${lastRow}`)
        .join(' '),
      min: 1,
      max: 6,
      errorTitle: 'Ungültige Note',
      error: 'Bitte eine Note zwischen 1 und 6 eingeben.',
    });
  }
  if (categoryColumns.length > 0) {
    validations.push({
      sqref: `${cellRef(WEIGHT_ROW, 1)}:${cellRef(WEIGHT_ROW, finalColumn - 1)}`,
      min: 0,
      errorTitle: 'Ungültige Gewichtung',
      error: 'Die Gewichtung muss größer als 0 sein.',
    });
  }

  return {
    name: sanitizeSheetName(subject.name),
    rows,
    columnWidths,
    merges,
    frozenRows: HEADER_ROWS,
    frozenColumns: 1,
    validations,
  };
}

/** Downloads the subject as an .xlsx file whose averages are live formulas. */
export function exportSubjectToXlsx(schoolClass: SchoolClass, subject: Subject): void {
  const bytes = buildXlsx([buildSubjectSheet(schoolClass, subject)]);
  const blob = new Blob([bytes as BlobPart], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
  downloadBlob(blob, `${schoolClass.name}-${subject.name}.xlsx`);
}
