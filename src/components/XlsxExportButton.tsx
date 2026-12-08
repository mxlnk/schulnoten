import { useSelectedClass, useSelectedSubject } from '../store/useStore';
import { exportSubjectToXlsx } from '../utils/xlsxExport';

/**
 * Exports the currently selected subject as an Excel file. Unlike the CSV
 * export, averages and final grades are formulas, so edits in Excel recalculate.
 */
export function XlsxExportButton() {
  const selectedClass = useSelectedClass();
  const selectedSubject = useSelectedSubject();

  if (!selectedClass || !selectedSubject) return null;

  return (
    <button
      onClick={() => exportSubjectToXlsx(selectedClass, selectedSubject)}
      title="Aktuelles Fach als Excel-Datei mit Formeln exportieren"
      className="flex items-center px-3 py-1.5 text-sm bg-white border border-gray-300 rounded-md hover:bg-gray-50"
    >
      <svg className="w-4 h-4 mr-1.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 10h18M3 14h18M10 3v18M5 3h14a2 2 0 012 2v14a2 2 0 01-2 2H5a2 2 0 01-2-2V5a2 2 0 012-2z" />
      </svg>
      Excel Export
    </button>
  );
}
