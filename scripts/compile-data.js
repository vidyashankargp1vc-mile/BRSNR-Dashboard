const fs = require('fs');
const path = require('path');
const Papa = require('papaparse');

const dataDir = path.join(__dirname, '../data');
const mappingFile = path.join(__dirname, '../data/hub-mapping.csv');

const IGNORED_STATUSES = ['received_at_ph', 'received_at_seller'];
const ALLOWED_STATUSES = ['dispatched_to_mh', 'received_at_mh'];

// Shipment-level detail (Bag ID, Shipment ID, Casper ID) is kept only for the last N days.
// Everything older is aggregated into counts per unique combination of AGG_DIMS.
const DETAIL_DAYS = 7;
const AGG_DIMS = ['Date', 'HubName', 'Zone', 'LOB', 'GM', 'RM', 'AM', 'MH', 'WM', 'SellerName', 'PartnerName', 'RCA'];
const DETAIL_FIELDS = ['Date', 'ShipmentId', 'CasperId', 'BagId', 'Status', 'HubName', 'Zone', 'LOB', 'GM', 'RM', 'AM', 'MH', 'WM', 'SellerName', 'PartnerName', 'RCA'];
const ISO_RE = /^\d{4}-\d{2}-\d{2}$/;

function isInvalid(val) {
  if (!val) return true;
  const clean = String(val).trim().toUpperCase();
  return (
    clean === '#N/A' || clean === 'N/A' || clean === 'NA' ||
    clean === '#VALUE!' || clean === 'UNKNOWN ZONE' ||
    clean === 'UNASSIGNED' || clean.startsWith('UNASSIGNED')
  );
}

function cleanVal(val, defaultVal = 'Unassigned') {
  return isInvalid(val) ? defaultVal : String(val).trim();
}

function parseDateStrFast(str) {
  if (!str) return null;
  const p = str.trim().split(/[-/]/);
  if (p.length === 3) {
    return p[0].length === 4
      ? new Date(parseInt(p[0]), parseInt(p[1]) - 1, parseInt(p[2]))
      : new Date(parseInt(p[2]), parseInt(p[1]) - 1, parseInt(p[0]));
  }
  const nativeDate = Date.parse(str);
  return !isNaN(nativeDate) ? new Date(nativeDate) : null;
}

function formatDateISO(dateObj) {
  if (!dateObj || isNaN(dateObj.getTime())) return null;
  const year = dateObj.getFullYear();
  const month = String(dateObj.getMonth() + 1).padStart(2, '0');
  const day = String(dateObj.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function getMonthKey(dateObj) {
  if (!dateObj || isNaN(dateObj.getTime())) return 'unknown-month';
  const year = dateObj.getFullYear();
  const month = String(dateObj.getMonth() + 1).padStart(2, '0');
  return `${year}-${month}`; // e.g., "2026-10"
}

// Columnar + dictionary encoding: low-cardinality fields become {dict, indexes}; near-unique fields stay raw.
function encodeTable(rows, fields) {
  const n = rows.length, dict = {}, cols = {};
  fields.forEach(f => {
    const idx = new Map(), list = [], col = new Array(n);
    for (let i = 0; i < n; i++) {
      const v = rows[i][f];
      let k = idx.get(v);
      if (k === undefined) { k = list.length; idx.set(v, k); list.push(v); }
      col[i] = k;
    }
    if (list.length > n * 0.5) cols[f] = rows.map(r => r[f]);
    else { dict[f] = list; cols[f] = col; }
  });
  return { n, fields, dict, cols };
}

function loadHubMapping() {
  const hubToGM = {};
  if (!fs.existsSync(mappingFile)) return hubToGM;
  const content = fs.readFileSync(mappingFile, 'utf8');
  const parsed = Papa.parse(content, { header: true, skipEmptyLines: true });
  parsed.data.forEach(row => {
    const hub = row['ph_name'] || row['Hub'] || row['PH Name'];
    const gm = row['GM'];
    if (hub && gm) hubToGM[hub.trim().toLowerCase()] = gm.trim();
  });
  return hubToGM;
}

async function run() {
  console.log('Starting CSV consolidation by month...');
  if (!fs.existsSync(dataDir)) process.exit(1);

  const hubMap = loadHubMapping();
  const files = fs.readdirSync(dataDir)
    .filter(f => f.endsWith('.csv') && f !== 'hub-mapping.csv')
    .sort().reverse(); // newest first, same dedup order as old frontend
  const seenIds = new Set();
  const allRows = []; // deduped, filtered shipment rows (aggregated below)
  const gmShipments = {};

  files.forEach(file => {
    const filePath = path.join(dataDir, file);
    const content = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = Papa.parse(content, { header: true, skipEmptyLines: true });
    const fileDate = (file.match(/\d{4}-\d{2}-\d{2}/) || [''])[0];

    parsed.data.forEach(row => {
      // 1. Daily shipment baseline files
      if (row['Shipment'] !== undefined || row['shipment'] !== undefined) {
        const hubRaw = row['Hub'] || row['ph_name'] || row['PH Name'] || '';
        const rawDateStr = row['Date'] || row['date'] || '';
        const parsedDt = parseDateStrFast(rawDateStr);
        const normDateStr = parsedDt ? formatDateISO(parsedDt) : rawDateStr;
        const shipmentVal = parseFloat(row['Shipment'] || row['shipment']) || 0;
        const gm = hubMap[hubRaw.trim().toLowerCase()] || row['GM'];

        if (gm && normDateStr) {
          const cleanGM = cleanVal(gm, 'Unassigned GM');
          if (!gmShipments[cleanGM]) gmShipments[cleanGM] = {};
          gmShipments[cleanGM][normDateStr] = (gmShipments[cleanGM][normDateStr] || 0) + shipmentVal;
        }
      }

      // 2. Main BRSNR records
      const id = row['ShipmentId'] || row['Shipment ID'];
      if (id && !seenIds.has(id)) {
        const dtStr = row['Date'] || row['date'] || fileDate;
        const pd = parseDateStrFast(dtStr);
        const status = cleanVal(row['Status'] || row['Shipment Status'], 'Unknown Status');

        if (!IGNORED_STATUSES.includes(status)) {
          seenIds.add(id); // before the filter, so the newest row still wins dedup
          const mh = cleanVal(row['MH Name'] || row['MH'], 'Unassigned MH');
          const st = status.toLowerCase().replace(/[\s-]+/g, '_');

          // Same filters the dashboard applies on load: keep only these statuses, drop GMH
          if (ALLOWED_STATUSES.includes(st) && !mh.toUpperCase().includes('GMH')) {
            allRows.push({
              MonthKey: getMonthKey(pd),
              Date: pd ? formatDateISO(pd) : 'Unassigned Date',
              ShipmentId: id,
              HubName: cleanVal(row['Hub Name'] || row['PH Name'], 'Unassigned'),
              SellerName: cleanVal(row['seller_name'] || row['Seller name'], 'Unknown Seller'),
              Status: status,
              Zone: cleanVal(row['Zone'], 'Unknown Zone'),
              LOB: cleanVal(row['Line_of_Business'] || row['LIB'] || row['LOB'], 'Unassigned'),
              WM: cleanVal(row['FE_Name'] || row['WM name'], 'Unassigned WM / FE'),
              MH: mh,
              RCA: cleanVal(row['RCA'], 'None'),
              BagId: cleanVal(row['BagId'], 'None'),
              GM: cleanVal(row['GM'], 'Unassigned GM'),
              RM: cleanVal(row['RM'], 'None'),
              AM: cleanVal(row['AM'], 'None'),
              PartnerName: cleanVal(row['Partner Name'] || row['Partner'] || row['partner_name'] || row['partner'], 'None'),
              CasperId: cleanVal(row['casper_id'] || row['casper id'] || row['Casper_id'] || row['Casper id'] || row['CasperId'], 'None')
            });
          }
        }
      }
    });
  });

  // Detail window = last DETAIL_DAYS days of data
  let maxDate = '';
  allRows.forEach(r => { if (ISO_RE.test(r.Date) && r.Date > maxDate) maxDate = r.Date; });
  let cutoff = '';
  if (maxDate) {
    const d = new Date(maxDate + 'T00:00:00Z');
    d.setUTCDate(d.getUTCDate() - (DETAIL_DAYS - 1));
    cutoff = d.toISOString().slice(0, 10);
  }
  const detailRows = allRows.filter(r => ISO_RE.test(r.Date) && r.Date >= cutoff);

  // Aggregate all rows per month: one row per unique AGG_DIMS combination + Count
  const monthAgg = {}; // { "2026-10": { map: Map(key -> index), rows: [], counts: [] } }
  allRows.forEach(r => {
    const m = monthAgg[r.MonthKey] || (monthAgg[r.MonthKey] = { map: new Map(), rows: [], counts: [] });
    const key = AGG_DIMS.map(d => r[d]).join('\u0001');
    const i = m.map.get(key);
    if (i === undefined) { m.map.set(key, m.rows.length); m.rows.push(r); m.counts.push(1); }
    else m.counts[i]++;
  });

  const manifest = [];
  Object.keys(monthAgg).sort().forEach(monthKey => {
    const fileName = `master-data-${monthKey}.json`;
    const m = monthAgg[monthKey];
    const payload = { month: monthKey, ...encodeTable(m.rows, AGG_DIMS), counts: m.counts };
    fs.writeFileSync(path.join(dataDir, fileName), JSON.stringify(payload));
    manifest.push(fileName);
    const total = m.counts.reduce((a, b) => a + b, 0);
    console.log(`Compiled ${total} shipments as ${m.rows.length} rows into ${fileName}`);
  });

  // Shipment-level detail for the last DETAIL_DAYS days
  const detailPayload = { days: DETAIL_DAYS, from: cutoff, to: maxDate, ...encodeTable(detailRows, DETAIL_FIELDS) };
  fs.writeFileSync(path.join(dataDir, 'master-detail.json'), JSON.stringify(detailPayload));
  console.log(`Detail: ${detailRows.length} shipments (${cutoff} to ${maxDate}) into master-detail.json`);

  // GM shipment denominators, written once
  fs.writeFileSync(path.join(dataDir, 'master-gm-shipments.json'), JSON.stringify(gmShipments));

  // Manifest so the frontend knows which month files exist
  fs.writeFileSync(path.join(dataDir, 'master-manifest.json'), JSON.stringify(manifest));
}

run();
