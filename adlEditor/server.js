// Backend: parses/serializes the .adl (XML) file and serves the editor UI.
import express from 'express';
import { XMLParser, XMLBuilder } from 'fast-xml-parser';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const app = express();
app.use(express.json({ limit: '300mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// Default target file — can be overridden via ADL_FILE env var or ?path= query param.
const DEFAULT_ADL_PATH =
  process.env.ADL_FILE ||
  '/Users/dinesh.ramalingam/Library/CloudStorage/OneDrive-Honeywell/Documents/#SoftLinks/Documents - DL AirportBusiness SW/General/Projects/Dubai_DXB/fromSite/DXB_Site_Files(FroTo)/Airportdescription_ADL.adl';

// Force every element into an array so the JSON shape is uniform regardless of
// how many siblings a given tag has (critical for reliably round-tripping the XML).
const parserOptions = {
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  allowBooleanAttributes: true,
  parseAttributeValue: false,
  parseTagValue: false,
  trimValues: true,
  ignoreDeclaration: true, // we re-add the <?xml ... ?> + DOCTYPE header manually on save
  // Force every *element* (not attribute) into an array so the JSON shape is
  // uniform regardless of sibling count — critical for reliable XML round-tripping.
  isArray: (tagName, jPath, isLeafNode, isAttribute) => !isAttribute,
};

const builderOptions = {
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  format: true,
  indentBy: '\t',
  suppressEmptyNode: false,
};

function resolvePath(p) {
  return p && String(p).trim() ? p : DEFAULT_ADL_PATH;
}

app.get('/api/tree', (req, res) => {
  const filePath = resolvePath(req.query.path);
  try {
    const xml = fs.readFileSync(filePath, 'utf-8');
    const parser = new XMLParser(parserOptions);
    const tree = parser.parse(xml);
    res.json({ ok: true, tree, path: filePath });
  } catch (err) {
    res.status(500).json({ ok: false, error: String(err && err.message ? err.message : err) });
  }
});

app.post('/api/save', (req, res) => {
  const { tree, path: filePath } = req.body || {};
  const target = resolvePath(filePath);
  if (!tree) return res.status(400).json({ ok: false, error: 'Missing tree in request body' });
  try {
    let backup = null;
    if (fs.existsSync(target)) {
      backup = `${target}.bak-${Date.now()}`;
      fs.copyFileSync(target, backup);
    }
    const builder = new XMLBuilder(builderOptions);
    const xml = builder.build(tree);
    const header = '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE adl>\n';
    fs.writeFileSync(target, header + xml, 'utf-8');
    res.json({ ok: true, backup, path: target });
  } catch (err) {
    res.status(500).json({ ok: false, error: String(err && err.message ? err.message : err) });
  }
});

const PORT = process.env.PORT || 5177;
app.listen(PORT, () => {
  console.log(`ADL editor running at http://localhost:${PORT}`);
  console.log(`Default file: ${DEFAULT_ADL_PATH}`);
});
