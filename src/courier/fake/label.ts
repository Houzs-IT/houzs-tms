import type { LabelFile } from '../courier';
import { code128Widths } from './code128';
import type { FakeOrder } from './store';

const PAGE_WIDTH = 298;
const PAGE_HEIGHT = 420;
const MARGIN = 20;
const BARCODE_BOTTOM = 230;
const BARCODE_HEIGHT = 90;

const pdfText = (text: string) => text.replace(/[^\x20-\x7e]/g, '?').replace(/[\\()]/g, String.raw`\$&`);

const textLine = (size: number, y: number, text: string) => `BT /F1 ${String(size)} Tf ${String(MARGIN)} ${String(y)} Td (${pdfText(text)}) Tj ET`;

function barcode(text: string): string {
  const widths = code128Widths(text);
  const modulePoints = (PAGE_WIDTH - 2 * MARGIN) / widths.reduce((sum, width) => sum + width, 0);
  let modulesBefore = 0;
  const bars: string[] = [];
  for (const [index, width] of widths.entries()) {
    if (index % 2 === 0) {
      const x = (MARGIN + modulesBefore * modulePoints).toFixed(3);
      bars.push(`${x} ${String(BARCODE_BOTTOM)} ${(width * modulePoints).toFixed(3)} ${String(BARCODE_HEIGHT)} re`);
    }
    modulesBefore += width;
  }
  return `${bars.join('\n')}\nf`;
}

function pageContent(order: FakeOrder): string {
  return [
    textLine(16, 380, 'SAMPLE LABEL'),
    textLine(10, 362, 'SAMPLE LABEL - DO NOT POST'),
    barcode(order.trackingNo),
    textLine(16, 205, order.trackingNo),
    textLine(10, 180, `Order ref: ${order.orderRef}`),
    textLine(10, 164, `Weight: ${(order.weightG / 1000).toFixed(2)} kg`),
  ].join('\n');
}

/** The sample AWB: one A6 page per parcel, with the tracking number as a Code 128 barcode. */
export function sampleLabel(orders: FakeOrder[]): LabelFile {
  const pageObject = (index: number) => 4 + index * 2;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Count ${String(orders.length)} /Kids [${orders.map((_order, index) => `${String(pageObject(index))} 0 R`).join(' ')}] >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    ...orders.flatMap((order, index) => {
      const content = pageContent(order);
      return [
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${String(PAGE_WIDTH)} ${String(PAGE_HEIGHT)}] /Resources << /Font << /F1 3 0 R >> >> /Contents ${String(pageObject(index) + 1)} 0 R >>`,
        `<< /Length ${String(content.length)} >>\nstream\n${content}\nendstream`,
      ];
    }),
  ];

  let file = '%PDF-1.4\n';
  const offsets: number[] = [];
  for (const [index, object] of objects.entries()) {
    offsets.push(file.length);
    file += `${String(index + 1)} 0 obj\n${object}\nendobj\n`;
  }
  const tableOffset = file.length;
  const size = String(objects.length + 1);
  const rows = offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
  file += `xref\n0 ${size}\n0000000000 65535 f \n${rows}trailer\n<< /Size ${size} /Root 1 0 R >>\nstartxref\n${String(tableOffset)}\n%%EOF\n`;
  return { contentType: 'application/pdf', bytes: new TextEncoder().encode(file) };
}
