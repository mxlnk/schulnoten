import { strToU8, zipSync } from 'fflate';

/**
 * Minimal .xlsx writer: one or more sheets of plain values and formulas with a
 * small fixed set of cell styles.
 *
 * Hand-written instead of using ExcelJS/SheetJS: ExcelJS ships a ~0.9 MB
 * prebuilt browser bundle (which the PWA would precache on every device) and
 * pulls unmaintained Node-only dependencies with open advisories into
 * `dependencies`; the free SheetJS build cannot style cells. Our needs are
 * narrow, so writing the OOXML parts directly and zipping them with fflate is
 * a few KB and fully under our control.
 */

/** Named cell styles; the order defines the style index written to the file. */
const STYLE_KEYS = [
  'default',
  'header',
  'headerLeft',
  'weight',
  'weightLeft',
  'grade',
  'average',
  'final',
  'finalText',
] as const;

export type CellStyle = (typeof STYLE_KEYS)[number];

export interface Cell {
  /**
   * Literal value, or — when `formula` is set — the cached result. Cached
   * results matter: previews (Quick Look, mail clients, phone viewers) show
   * them without recalculating, while Excel recalculates on open anyway
   * (`fullCalcOnLoad`).
   */
  value?: string | number;
  /** Formula in English function syntax with `,` separators, no leading `=`. */
  formula?: string;
  style?: CellStyle;
}

export interface DataValidation {
  /** Space-separated list of ranges, e.g. "B4:C9 E4:E9". */
  sqref: string;
  /** With `max`: min ≤ value ≤ max. Without: value > min. */
  min: number;
  max?: number;
  errorTitle: string;
  error: string;
}

export interface Sheet {
  name: string;
  /** rows[r][c], zero-based; missing entries are empty cells. */
  rows: (Cell | undefined)[][];
  /** Column widths in characters, by zero-based column index. */
  columnWidths: number[];
  /** Merged ranges such as "B1:D1". */
  merges: string[];
  /** Number of rows/columns kept visible while scrolling. */
  frozenRows: number;
  frozenColumns: number;
  validations: DataValidation[];
}

/** Zero-based column index → column letters (0 → A, 26 → AA). */
export function columnName(index: number): string {
  let name = '';
  let n = index + 1;
  while (n > 0) {
    const rem = (n - 1) % 26;
    name = String.fromCharCode(65 + rem) + name;
    n = Math.floor((n - 1) / 26);
  }
  return name;
}

/** Zero-based row/column → A1 reference. */
export function cellRef(row: number, col: number): string {
  return `${columnName(col)}${row + 1}`;
}

/**
 * Makes a string usable as a sheet name: Excel rejects names longer than 31
 * characters, containing []:*?/\, starting or ending with an apostrophe, or
 * equal to the reserved "History".
 */
export function sanitizeSheetName(name: string): string {
  let clean = name.replace(/[[\]:*?/\\]/g, '_').replace(/^'+|'+$/g, '').trim();
  clean = clean.slice(0, 31).trim();
  if (clean === '' || clean.toLowerCase() === 'history') clean = 'Tabelle1';
  return clean;
}

// Characters outside XML 1.0's allowed set (e.g. from pasted text) would make
// the whole file unreadable, so they are dropped rather than escaped.
// eslint-disable-next-line no-control-regex
const INVALID_XML_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g;

function escapeXml(text: string): string {
  return text
    .replace(INVALID_XML_CHARS, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function textElement(text: string): string {
  const escaped = escapeXml(text);
  const preserve = escaped !== escaped.trim() ? ' xml:space="preserve"' : '';
  return `<t${preserve}>${escaped}</t>`;
}

function isNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function cellXml(cell: Cell, ref: string): string {
  const s = cell.style && cell.style !== 'default' ? ` s="${STYLE_KEYS.indexOf(cell.style)}"` : '';

  if (cell.formula !== undefined) {
    const f = `<f>${escapeXml(cell.formula)}</f>`;
    if (isNumber(cell.value)) {
      return `<c r="${ref}"${s}>${f}<v>${cell.value}</v></c>`;
    }
    // Formulas returning text (incl. "" for "no grade") need t="str".
    const text = typeof cell.value === 'string' ? cell.value : '';
    return `<c r="${ref}"${s} t="str">${f}<v>${escapeXml(text)}</v></c>`;
  }

  if (isNumber(cell.value)) {
    return `<c r="${ref}"${s}><v>${cell.value}</v></c>`;
  }
  if (typeof cell.value === 'string' && cell.value !== '') {
    // Inline strings avoid a sharedStrings part. They are also never parsed
    // as formulas, so names like "=Müller" stay harmless (unlike in CSV).
    return `<c r="${ref}"${s} t="inlineStr"><is>${textElement(cell.value)}</is></c>`;
  }
  return `<c r="${ref}"${s}/>`;
}

function worksheetXml(sheet: Sheet): string {
  const parts: string[] = [];

  // Child elements must follow the schema order (sheetViews, cols, sheetData,
  // mergeCells, dataValidations, pageMargins) or Excel reports a broken file.
  if (sheet.frozenRows > 0 || sheet.frozenColumns > 0) {
    const topLeft = cellRef(sheet.frozenRows, sheet.frozenColumns);
    const pane =
      sheet.frozenRows > 0 && sheet.frozenColumns > 0
        ? 'bottomRight'
        : sheet.frozenRows > 0
          ? 'bottomLeft'
          : 'topRight';
    const xSplit = sheet.frozenColumns > 0 ? ` xSplit="${sheet.frozenColumns}"` : '';
    const ySplit = sheet.frozenRows > 0 ? ` ySplit="${sheet.frozenRows}"` : '';
    parts.push(
      `<sheetViews><sheetView workbookViewId="0">` +
        `<pane${xSplit}${ySplit} topLeftCell="${topLeft}" activePane="${pane}" state="frozen"/>` +
        `<selection pane="${pane}" activeCell="${topLeft}" sqref="${topLeft}"/>` +
        `</sheetView></sheetViews>`
    );
  }

  if (sheet.columnWidths.length > 0) {
    const cols = sheet.columnWidths
      .map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`)
      .join('');
    parts.push(`<cols>${cols}</cols>`);
  }

  const rows = sheet.rows
    .map((row, r) => {
      const cells = row
        .map((cell, c) => (cell ? cellXml(cell, cellRef(r, c)) : ''))
        .join('');
      return `<row r="${r + 1}">${cells}</row>`;
    })
    .join('');
  parts.push(`<sheetData>${rows}</sheetData>`);

  if (sheet.merges.length > 0) {
    const merges = sheet.merges.map((ref) => `<mergeCell ref="${ref}"/>`).join('');
    parts.push(`<mergeCells count="${sheet.merges.length}">${merges}</mergeCells>`);
  }

  if (sheet.validations.length > 0) {
    const validations = sheet.validations
      .map((v) => {
        const operator = v.max === undefined ? ' operator="greaterThan"' : '';
        const formula2 = v.max === undefined ? '' : `<formula2>${v.max}</formula2>`;
        return (
          `<dataValidation type="decimal"${operator} allowBlank="1" showErrorMessage="1"` +
          ` errorTitle="${escapeXml(v.errorTitle)}" error="${escapeXml(v.error)}" sqref="${v.sqref}">` +
          `<formula1>${v.min}</formula1>${formula2}</dataValidation>`
        );
      })
      .join('');
    parts.push(`<dataValidations count="${sheet.validations.length}">${validations}</dataValidations>`);
  }

  parts.push('<pageMargins left="0.7" right="0.7" top="0.78" bottom="0.78" header="0.3" footer="0.3"/>');

  return (
    XML_HEADER +
    `<worksheet xmlns="${NS_MAIN}" xmlns:r="${NS_REL}">${parts.join('')}</worksheet>`
  );
}

const XML_HEADER = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const NS_MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const NS_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const NS_PKG_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const REL_TYPE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

// Colours mirror the grade sheet in the app (Tailwind gray-50/100/300/500).
const GRAY_50 = 'FFF9FAFB';
const GRAY_100 = 'FFF3F4F6';
const GRAY_300 = 'FFD1D5DB';
const GRAY_500 = 'FF6B7280';

/** Built-in number format 2 is "0.00", matching how the app shows grades. */
const FMT_TWO_DECIMALS = 2;

const STYLES_XML =
  XML_HEADER +
  `<styleSheet xmlns="${NS_MAIN}">` +
  '<fonts count="3">' +
  '<font><sz val="11"/><name val="Calibri"/><family val="2"/></font>' +
  '<font><b/><sz val="11"/><name val="Calibri"/><family val="2"/></font>' +
  `<font><sz val="10"/><color rgb="${GRAY_500}"/><name val="Calibri"/><family val="2"/></font>` +
  '</fonts>' +
  // Fill indexes 0 and 1 are reserved by the spec (none, gray125).
  '<fills count="4">' +
  '<fill><patternFill patternType="none"/></fill>' +
  '<fill><patternFill patternType="gray125"/></fill>' +
  `<fill><patternFill patternType="solid"><fgColor rgb="${GRAY_100}"/><bgColor indexed="64"/></patternFill></fill>` +
  `<fill><patternFill patternType="solid"><fgColor rgb="${GRAY_50}"/><bgColor indexed="64"/></patternFill></fill>` +
  '</fills>' +
  '<borders count="2">' +
  '<border><left/><right/><top/><bottom/><diagonal/></border>' +
  `<border><left/><right/><top/><bottom style="thin"><color rgb="${GRAY_300}"/></bottom><diagonal/></border>` +
  '</borders>' +
  '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
  `<cellXfs count="${STYLE_KEYS.length}">` +
  // Same order as STYLE_KEYS.
  /* default    */ '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
  /* header     */ '<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>' +
  /* headerLeft */ '<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>' +
  /* weight     */ '<xf numFmtId="0" fontId="2" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment horizontal="center"/></xf>' +
  /* weightLeft */ '<xf numFmtId="0" fontId="2" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment horizontal="left"/></xf>' +
  /* grade      */ `<xf numFmtId="${FMT_TWO_DECIMALS}" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyAlignment="1"><alignment horizontal="center"/></xf>` +
  /* average    */ `<xf numFmtId="${FMT_TWO_DECIMALS}" fontId="0" fillId="3" borderId="0" xfId="0" applyNumberFormat="1" applyFill="1" applyAlignment="1"><alignment horizontal="center"/></xf>` +
  /* final      */ `<xf numFmtId="${FMT_TWO_DECIMALS}" fontId="0" fillId="2" borderId="0" xfId="0" applyNumberFormat="1" applyFill="1" applyAlignment="1"><alignment horizontal="center"/></xf>` +
  /* finalText  */ '<xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment horizontal="center"/></xf>' +
  '</cellXfs>' +
  '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>' +
  '</styleSheet>';

/** Serializes the sheets into the bytes of an .xlsx file. */
export function buildXlsx(sheets: Sheet[]): Uint8Array {
  const sheetOverrides = sheets
    .map(
      (_, i) =>
        `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`
    )
    .join('');

  const contentTypes =
    XML_HEADER +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
    sheetOverrides +
    '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
    '</Types>';

  const rootRels =
    XML_HEADER +
    `<Relationships xmlns="${NS_PKG_REL}">` +
    `<Relationship Id="rId1" Type="${REL_TYPE}/officeDocument" Target="xl/workbook.xml"/>` +
    '</Relationships>';

  const sheetEntries = sheets
    .map((s, i) => `<sheet name="${escapeXml(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`)
    .join('');

  // fullCalcOnLoad makes Excel/LibreOffice recompute every formula when the
  // file is opened, so the formulas — not our cached values — are the truth.
  const workbook =
    XML_HEADER +
    `<workbook xmlns="${NS_MAIN}" xmlns:r="${NS_REL}">` +
    `<sheets>${sheetEntries}</sheets>` +
    '<calcPr calcId="191029" fullCalcOnLoad="1"/>' +
    '</workbook>';

  const workbookRels =
    XML_HEADER +
    `<Relationships xmlns="${NS_PKG_REL}">` +
    sheets
      .map(
        (_, i) =>
          `<Relationship Id="rId${i + 1}" Type="${REL_TYPE}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`
      )
      .join('') +
    `<Relationship Id="rId${sheets.length + 1}" Type="${REL_TYPE}/styles" Target="styles.xml"/>` +
    '</Relationships>';

  const files: Record<string, Uint8Array> = {
    '[Content_Types].xml': strToU8(contentTypes),
    '_rels/.rels': strToU8(rootRels),
    'xl/workbook.xml': strToU8(workbook),
    'xl/_rels/workbook.xml.rels': strToU8(workbookRels),
    'xl/styles.xml': strToU8(STYLES_XML),
  };
  sheets.forEach((sheet, i) => {
    files[`xl/worksheets/sheet${i + 1}.xml`] = strToU8(worksheetXml(sheet));
  });

  return zipSync(files, { level: 6 });
}
