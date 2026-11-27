import { all, one } from './db.js';
export function catalogRecords(db, entity, rows) {
  const meta = new Map(all(db, 'SELECT * FROM catalog_meta WHERE entity=?', entity).map(m => [m.record_id, m]));
  return rows.map(row => {
    const m = meta.get(row.id);
    return m ? { ...row, ...JSON.parse(m.details), source_url: m.source_url, verified_at: m.verified_at } : row;
  });
}
export function catalogRecord(db, entity, row) {
  return row ? catalogRecords(db, entity, [row])[0] : row;
}
export function validateCity(value) {
  return typeof value === 'string' && ['', 'all', 'Душанбе', 'Худжанд'].includes(value);
}
