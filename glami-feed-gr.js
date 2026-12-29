/**
 * GLAMI Product Feed Generator v3.0 for EMMANUELA
 *
 * Generates a valid XML product feed per GLAMI.gr specifications.
 *
 * Key features:
 *   - ALL active products (same as Google Shopping feed)
 *   - COLOR-GROUPED: 1 SHOPITEM per color × secondOption per product
 *   - Every entry has a color PARAM (mandatory for variant grouping)
 *   - Size variants handled via URL_SIZE per entry
 *   - Skips out-of-stock variants
 *   - GLAMI CATEGORYTEXT mapping from Shopify product types
 *   - UPPERCASE XML tags as required by GLAMI
 *   - ITEM_ID = representative Shopify Variant ID (must match GLAMI piXel)
 *   - ITEMGROUP_ID = Shopify Product ID (groups color variants together)
 *   - Buffer.concat UTF-8 fix for Greek characters
 *   - CI cooldown + retry for API throttle handling
 *
 * v3.1 changes (2026-08-17):
 *   - DELIVERY block (ACS, DELIVERY_PRICE 0 — free GR shipping, per GLAMI recommendations)
 *   - size_system=EU PARAM, ONLY for entries whose sizes are all EU ring numbers (44-75)
 *
 * v3.0 changes (2026-03-20):
 *   - Μονό/Ζευγάρι split: separate entries per color × second option (correct prices)
 *   - Color-correct images: variant boundary heuristic (no cross-color contamination)
 *   - Smart title: skip redundant color suffix when material phrase implies it
 *
 * v2.0 changes (2026-02-09):
 *   - Color-grouped entries (1 per color, not 1 per variant) — fixes 1,298 blocked duplicates
 *   - Every entry now has color PARAM (default: "ασημί" for unmapped)
 *   - "Χρώμα μετάλλου" option name support
 *   - Buffer.concat UTF-8 fix (same as BestPrice/Skroutz)
 *   - API retry with exponential backoff (5 retries)
 *   - CI cooldown (30s) for GitHub Actions
 *
 * Usage:
 *   node glami-feed-gr.js                    # Generate feed
 *   node glami-feed-gr.js --validate         # Generate and show sample for validation
 *
 * Output: feeds/glami-gr.xml
 *
 * Created: 2026-02-06
 * Updated: 2026-03-20 — v3.0: Μονό/Ζευγάρι split, color-correct images, smart titles
 */

const https = require('https');
const fs = require('fs');
const path = require('path');

// ============================================
// CONFIGURATION
// ============================================

const SHOPIFY_STORE = 'emmanuela-gr.myshopify.com';
const ACCESS_TOKEN = process.env.SHOPIFY_ACCESS_TOKEN;
if (!ACCESS_TOKEN) {
  console.error('ERROR: SHOPIFY_ACCESS_TOKEN environment variable not set!');
  console.error('   Set it with: set SHOPIFY_ACCESS_TOKEN=your_token_here');
  process.exit(1);
}
const API_VERSION = '2024-01';
const BRAND = 'Emmanuela - handcrafted for you';
const OUTPUT_DIR = path.join(__dirname, 'feeds');

// ─────────────────────────────────────────────────────────────────────────────
// PKGFILTER (14/09/2026, έγκριση Bill) — ΚΑΜΙΑ ΦΩΤΟΓΡΑΦΙΑ ΣΥΣΚΕΥΑΣΙΑΣ ΣΤΙΣ ΕΠΙΠΛΕΟΝ ΕΙΚΟΝΕΣ
// Το boundary heuristic παίρνει την εικόνα της παραλλαγής ΚΑΙ ό,τι ακολουθεί ως την επόμενη
// ανατεθειμένη ⇒ το κουτί δώρου (συνήθως τελευταίο) έμπαινε ως επιπλέον εικόνα σε ~225 καταχωρήσεις.
// Η προδιαγραφή BestPrice: «χωρίς λογότυπο κατασκευαστή ή καταστήματος, λευκό/ανοιχτόχρωμο φόντο».
// Πηγή δεδομένων = ΤΟ ΚΟΙΝΟ skroutz-jewelry-packaging.json (λωρίδα Skroutz, dHash) + όνομα + 1 επιπλέον
// αρχείο που λείπει από εκείνη τη λίστα (dHash d=0, ελεγμένο με το μάτι 14/09 — αφαίρεσέ το όταν μπει εκεί).
// ΜΟΝΟ ΑΦΑΙΡΕΤΙΚΟ: βγάζει εικόνες από όσες ήδη επιλέχθηκαν, ΠΟΤΕ δεν γεμίζει τη θέση με άλλη.
// Η ΚΥΡΙΑ εικόνα δεν αγγίζεται. Kill-switch χωρίς deploy: GLAMI_NO_PKGFILTER=1
// ─────────────────────────────────────────────────────────────────────────────
const PKG_NAME_RE = /(?:925[-_]sterling[-_]silver[-_]jewelry[-_]gift[-_]packaging|gift[-_]packaging|packaging[-_]emmanuela|packaging[-_]photo|emmanuela[-_]925[-_]sterling[-_]silver[-_]packaging)/i;
const PKG_EXTRA = ['ashmenio-mple-skoylariki-cuff-fidi-apo-ashmi-925-kosmhmata-emmanuela-856327.jpg'];
let PKG_FILES = new Set(PKG_EXTRA);
const PKG_ON = process.env.GLAMI_NO_PKGFILTER !== '1';
if (PKG_ON) {
  try {
    const pj = JSON.parse(fs.readFileSync(path.join(__dirname, 'skroutz-jewelry-packaging.json'), 'utf8'));
    for (const f of (pj && pj.files) || []) PKG_FILES.add(String(f).toLowerCase());
    console.log(`  [PKGFILTER] λίστα συσκευασίας: ${PKG_FILES.size} αρχεία (generated ${(pj && pj.generated) || 'undated'}) + όνομα`);
  } catch (e) {
    console.error(`  [PKGFILTER] WARNING: skroutz-jewelry-packaging.json δεν διαβάζεται (${e.message}) — φίλτρο ΜΟΝΟ με όνομα + ${PKG_EXTRA.length} επιπλέον.`);
  }
} else {
  console.log('  [PKGFILTER] ΑΝΕΝΕΡΓΟ (GLAMI_NO_PKGFILTER=1)');
}
function isPackagingImage(url) {
  if (!PKG_ON || !url) return false;
  const b = (String(url).split('/').pop() || '').split('?')[0].toLowerCase();
  return PKG_FILES.has(b) || PKG_NAME_RE.test(b);
}

// ─────────────────────────────────────────────────────────────────────────────
// PHOTOEXCL (15/09/2026, έγκριση Bill «ναι σε όλα») — ΕΠΙΠΛΕΟΝ ΦΩΤΟΓΡΑΦΙΕΣ ΑΛΛΗΣ ΑΠΟΧΡΩΣΗΣ + 2 ΚΑΤΑΧΩΡΗΣΕΙΣ ΧΩΡΙΣ ΦΩΤΟ ΤΟΥ ΧΡΩΜΑΤΟΣ ΤΟΥΣ
// Το boundary heuristic βάζει στις επιπλέον εικόνες ό,τι ακολουθεί την εικόνα της παραλλαγής ⇒ μετρήθηκαν 14/09
// 612 επιπλέον φωτογραφίες ΑΛΛΗΣ απόχρωσης σε 357 καταχωρήσεις BP (2 γύροι agents + οπτικό δείγμα 25/25).
// Δεδομένα: jewelry-photo-exclusions.json — κλειδί (handle, ΩΜΗ τιμή χρώματος Shopify, basename): ανεξάρτητο από
// τις κανονικοποιήσεις χρώματος που διαφέρουν μεταξύ BP και GLAMI.
// ΜΟΝΟ ΑΦΑΙΡΕΤΙΚΟ: βγάζει επιπλέον εικόνες (ποτέ την κύρια) και κόβει όσες καταχωρήσεις λέει το dropEntries.
// Αφαίρεση ΜΟΝΟ αν το κλειδί ισχύει για ΟΛΕΣ τις ωμές τιμές χρώματος της ομάδας.
// ⚠ ΠΑΓΩΜΕΝΟ: νέες/αναδιαταγμένες φωτογραφίες δεν καλύπτονται μέχρι νέα μέτρηση. Kill-switch: GLAMI_NO_PHOTOEXCL=1
// ─────────────────────────────────────────────────────────────────────────────
let PHOTOEXCL = { extras: {}, dropEntries: {} };
const PHOTOEXCL_ON = process.env.GLAMI_NO_PHOTOEXCL !== '1';
if (PHOTOEXCL_ON) {
  try {
    const pe = JSON.parse(fs.readFileSync(path.join(__dirname, 'jewelry-photo-exclusions.json'), 'utf8'));
    PHOTOEXCL = { extras: (pe && pe.extras) || {}, dropEntries: (pe && pe.dropEntries) || {} };
    console.log(`  [PHOTOEXCL] προϊόντα με αποκλεισμούς: ${Object.keys(PHOTOEXCL.extras).length} · καταχωρήσεις προς αποκοπή: ${Object.keys(PHOTOEXCL.dropEntries).length} (generated ${(pe && pe.generated) || 'undated'})`);
  } catch (e) {
    console.error(`  [PHOTOEXCL] WARNING: jewelry-photo-exclusions.json δεν διαβάζεται (${e.message}) — ΚΑΝΕΝΑΣ αποκλεισμός.`);
  }
} else {
  console.log('  [PHOTOEXCL] ΑΝΕΝΕΡΓΟ (GLAMI_NO_PHOTOEXCL=1)');
}
function photoExclRaws(variants) {
  return [...new Set((variants || []).map(v => extractVariantColor(v.selectedOptions)).filter(Boolean))];
}
function isExcludedExtra(handle, raws, url) {
  if (!PHOTOEXCL_ON || !raws.length || !url) return false;
  const byRaw = PHOTOEXCL.extras[handle]; if (!byRaw) return false;
  const b = (String(url).split('/').pop() || '').split('?')[0].toLowerCase();
  return raws.every(r => Array.isArray(byRaw[r]) && byRaw[r].includes(b));
}
function isDroppedEntry(handle, raws) {
  const d = PHOTOEXCL.dropEntries[handle];
  return !!(PHOTOEXCL_ON && Array.isArray(d) && raws.length && raws.every(r => d.includes(r)));
}
const DOMAIN = 'emmanuela.gr';

// ============================================
// GLAMI CATEGORY MAPPING
// ============================================

// Maps Shopify productType (lowercase) keywords to GLAMI category paths
const GLAMI_CATEGORY_MAP = {
  // --- Women's ---
  'γυναικεία δαχτυλίδια':       'Glami.gr | Γυναικεία ρούχα και παπούτσια | Γυναικεία κοσμήματα και ρολόγια | Γυναικεία δαχτυλίδια',
  'γυναικεία σκουλαρίκια':      'Glami.gr | Γυναικεία ρούχα και παπούτσια | Γυναικεία κοσμήματα και ρολόγια | Γυναικεία σκουλαρίκια',
  'γυναικεία κρεμαστά σκουλαρίκια': 'Glami.gr | Γυναικεία ρούχα και παπούτσια | Γυναικεία κοσμήματα και ρολόγια | Γυναικεία σκουλαρίκια',
  'γυναικεία καρφωτά σκουλαρίκια':  'Glami.gr | Γυναικεία ρούχα και παπούτσια | Γυναικεία κοσμήματα και ρολόγια | Γυναικεία σκουλαρίκια',
  'γυναικεία σκουλαρίκια κρίκοι':   'Glami.gr | Γυναικεία ρούχα και παπούτσια | Γυναικεία κοσμήματα και ρολόγια | Γυναικεία σκουλαρίκια',
  'γυναικεία σκουλαρίκια ear cuff':  'Glami.gr | Γυναικεία ρούχα και παπούτσια | Γυναικεία κοσμήματα και ρολόγια | Γυναικεία σκουλαρίκια',
  'γυναικεία σκουλαρίκια ear climber':'Glami.gr | Γυναικεία ρούχα και παπούτσια | Γυναικεία κοσμήματα και ρολόγια | Γυναικεία σκουλαρίκια',
  'γυναικεία σκουλαρίκια ear jacket':'Glami.gr | Γυναικεία ρούχα και παπούτσια | Γυναικεία κοσμήματα και ρολόγια | Γυναικεία σκουλαρίκια',
  'γυναικεία σκουλαρίκια μύτης':     'Glami.gr | Γυναικεία ρούχα και παπούτσια | Γυναικεία κοσμήματα και ρολόγια | Γυναικεία σκουλαρίκια',
  'γυναικεία βραχιόλια':        'Glami.gr | Γυναικεία ρούχα και παπούτσια | Γυναικεία κοσμήματα και ρολόγια | Γυναικεία βραχιόλια',
  'γυναικεία κολιέ':            'Glami.gr | Γυναικεία ρούχα και παπούτσια | Γυναικεία κοσμήματα και ρολόγια | Γυναικεία κολιέ',
  'γυναικεία μενταγιόν':        'Glami.gr | Γυναικεία ρούχα και παπούτσια | Γυναικεία κοσμήματα και ρολόγια | Γυναικεία μενταγιόν',
  'γυναικείες αλυσίδες':        'Glami.gr | Γυναικεία ρούχα και παπούτσια | Γυναικεία κοσμήματα και ρολόγια | Γυναικείες αλυσίδες',
  'καρφίτσες':                  'Glami.gr | Γυναικεία ρούχα και παπούτσια | Γυναικεία κοσμήματα και ρολόγια | Καρφίτσες',
  'γυναικεία σύνολα κοσμημάτων':'Glami.gr | Γυναικεία ρούχα και παπούτσια | Γυναικεία κοσμήματα και ρολόγια | Γυναικεία σύνολα κοσμημάτων',
  // --- Men's ---
  'ανδρικά δαχτυλίδια':         'Glami.gr | Ανδρικά ρούχα και παπούτσια | Ανδρικά κοσμήματα και ρολόγια | Ανδρικά δαχτυλίδια',
  'ανδρικά σκουλαρίκια':        'Glami.gr | Ανδρικά ρούχα και παπούτσια | Ανδρικά κοσμήματα και ρολόγια | Ανδρικά σκουλαρίκια',
  'ανδρικά σκουλαρίκια ear cuff':'Glami.gr | Ανδρικά ρούχα και παπούτσια | Ανδρικά κοσμήματα και ρολόγια | Ανδρικά σκουλαρίκια',
  'ανδρικά καρφωτά σκουλαρίκια':   'Glami.gr | Ανδρικά ρούχα και παπούτσια | Ανδρικά κοσμήματα και ρολόγια | Ανδρικά σκουλαρίκια',
  'ανδρικά σκουλαρίκια κρίκοι':    'Glami.gr | Ανδρικά ρούχα και παπούτσια | Ανδρικά κοσμήματα και ρολόγια | Ανδρικά σκουλαρίκια',
  'ανδρικά σκουλαρίκια ear climber':'Glami.gr | Ανδρικά ρούχα και παπούτσια | Ανδρικά κοσμήματα και ρολόγια | Ανδρικά σκουλαρίκια',
  'ανδρικά σκουλαρίκια ear jacket':'Glami.gr | Ανδρικά ρούχα και παπούτσια | Ανδρικά κοσμήματα και ρολόγια | Ανδρικά σκουλαρίκια',
  'ανδρικά βραχιόλια':          'Glami.gr | Ανδρικά ρούχα και παπούτσια | Ανδρικά κοσμήματα και ρολόγια | Ανδρικά βραχιόλια',
  'ανδρικά κολιέ':              'Glami.gr | Ανδρικά ρούχα και παπούτσια | Ανδρικά κοσμήματα και ρολόγια | Ανδρικά κολιέ',
  'ανδρικά μενταγιόν':          'Glami.gr | Ανδρικά ρούχα και παπούτσια | Ανδρικά κοσμήματα και ρολόγια | Ανδρικά μενταγιόν',
  'ανδρικές αλυσίδες':          'Glami.gr | Ανδρικά ρούχα και παπούτσια | Ανδρικά κοσμήματα και ρολόγια | Ανδρικές αλυσίδες',
  // --- Gender-neutral / generic ---
  'στέφανα γάμου':              'Glami.gr | Γυναικεία ρούχα και παπούτσια | Γυναικεία κοσμήματα και ρολόγια',
  'jewelry':                    'Glami.gr | Γυναικεία ρούχα και παπούτσια | Γυναικεία κοσμήματα και ρολόγια',
};

// Keyword-based fallback for partial matches
const GLAMI_CATEGORY_KEYWORDS = [
  // Women's - order matters, more specific first
  { keywords: ['γυναικεί', 'δαχτυλίδ'],   category: GLAMI_CATEGORY_MAP['γυναικεία δαχτυλίδια'] },
  { keywords: ['γυναικεί', 'σκουλαρίκ'],  category: GLAMI_CATEGORY_MAP['γυναικεία σκουλαρίκια'] },
  { keywords: ['γυναικεί', 'ear cuff'],   category: GLAMI_CATEGORY_MAP['γυναικεία σκουλαρίκια ear cuff'] },
  { keywords: ['γυναικεί', 'ear climber'],category: GLAMI_CATEGORY_MAP['γυναικεία σκουλαρίκια ear climber'] },
  { keywords: ['γυναικεί', 'ear jacket'], category: GLAMI_CATEGORY_MAP['γυναικεία σκουλαρίκια ear jacket'] },
  { keywords: ['γυναικεί', 'μύτης'],      category: GLAMI_CATEGORY_MAP['γυναικεία σκουλαρίκια μύτης'] },
  { keywords: ['γυναικεί', 'βραχιόλ'],    category: GLAMI_CATEGORY_MAP['γυναικεία βραχιόλια'] },
  { keywords: ['γυναικεί', 'κολιέ'],      category: GLAMI_CATEGORY_MAP['γυναικεία κολιέ'] },
  { keywords: ['γυναικεί', 'μενταγιόν'],  category: GLAMI_CATEGORY_MAP['γυναικεία μενταγιόν'] },
  { keywords: ['γυναικεί', 'αλυσίδ'],     category: GLAMI_CATEGORY_MAP['γυναικείες αλυσίδες'] },
  { keywords: ['καρφίτσ'],                 category: GLAMI_CATEGORY_MAP['καρφίτσες'] },
  { keywords: ['γυναικεί', 'σετ'],        category: GLAMI_CATEGORY_MAP['γυναικεία σύνολα κοσμημάτων'] },
  // Men's
  { keywords: ['ανδρικ', 'δαχτυλίδ'],     category: GLAMI_CATEGORY_MAP['ανδρικά δαχτυλίδια'] },
  { keywords: ['ανδρικ', 'σκουλαρίκ'],    category: GLAMI_CATEGORY_MAP['ανδρικά σκουλαρίκια'] },
  { keywords: ['ανδρικ', 'ear cuff'],     category: GLAMI_CATEGORY_MAP['ανδρικά σκουλαρίκια ear cuff'] },
  { keywords: ['ανδρικ', 'βραχιόλ'],      category: GLAMI_CATEGORY_MAP['ανδρικά βραχιόλια'] },
  { keywords: ['ανδρικ', 'κολιέ'],        category: GLAMI_CATEGORY_MAP['ανδρικά κολιέ'] },
  { keywords: ['ανδρικ', 'μενταγιόν'],    category: GLAMI_CATEGORY_MAP['ανδρικά μενταγιόν'] },
  { keywords: ['ανδρικ', 'αλυσίδ'],       category: GLAMI_CATEGORY_MAP['ανδρικές αλυσίδες'] },
  { keywords: ['ανδρικ', 'ear climber'],  category: GLAMI_CATEGORY_MAP['ανδρικά σκουλαρίκια'] },
  { keywords: ['ανδρικ', 'ear jacket'],   category: GLAMI_CATEGORY_MAP['ανδρικά σκουλαρίκια'] },
  { keywords: ['στέφαν', 'γάμ'],          category: GLAMI_CATEGORY_MAP['στέφανα γάμου'] },
  // Generic fallbacks
  { keywords: ['δαχτυλίδ'],               category: GLAMI_CATEGORY_MAP['γυναικεία δαχτυλίδια'] },
  { keywords: ['σκουλαρίκ'],              category: GLAMI_CATEGORY_MAP['γυναικεία σκουλαρίκια'] },
  { keywords: ['βραχιόλ'],                category: GLAMI_CATEGORY_MAP['γυναικεία βραχιόλια'] },
  { keywords: ['κολιέ', 'τσόκερ'],        category: GLAMI_CATEGORY_MAP['γυναικεία κολιέ'] },
  { keywords: ['κολιέ'],                  category: GLAMI_CATEGORY_MAP['γυναικεία κολιέ'] },
  { keywords: ['μενταγιόν'],              category: GLAMI_CATEGORY_MAP['γυναικεία μενταγιόν'] },
  { keywords: ['αλυσίδ'],                 category: GLAMI_CATEGORY_MAP['γυναικείες αλυσίδες'] },
  { keywords: ['σετ'],                    category: GLAMI_CATEGORY_MAP['γυναικεία σύνολα κοσμημάτων'] },
];

const DEFAULT_GLAMI_CATEGORY = 'Glami.gr | Γυναικεία ρούχα και παπούτσια | Γυναικεία κοσμήματα και ρολόγια';

function getGlamiCategory(productType) {
  if (!productType) return DEFAULT_GLAMI_CATEGORY;
  const type = productType.toLowerCase().trim();

  // Exact match first
  if (GLAMI_CATEGORY_MAP[type]) return GLAMI_CATEGORY_MAP[type];

  // Keyword-based match
  for (const entry of GLAMI_CATEGORY_KEYWORDS) {
    const allMatch = entry.keywords.every(kw => type.includes(kw));
    if (allMatch) return entry.category;
  }

  return DEFAULT_GLAMI_CATEGORY;
}

// ============================================
// COLOR MAPPING (Greek variant names → Greek color for GLAMI)
// ============================================

// v3.3 (23/12/2026): ο χάρτης του BestPrice αυτούσιος, με την ίδια σειρά (59 λέξεις· ο παλιός είχε 39, όλες μέσα με ίδια τιμή).
const COLOR_MAP_GREEK_V33 = {
  'ασημένιο': 'ασημί', 'ασημένια': 'ασημί', 'ασημένιος': 'ασημί', 'ασημί': 'ασημί',
  'επιχρυσωμένο': 'χρυσό', 'επιχρυσωμένα': 'χρυσό', 'επιχρυσωμένος': 'χρυσό',
  'επιχρυσωμένη': 'χρυσό', 'επιχυσωμένο': 'χρυσό',
  // v2.2 — ΣΥΜΜΕΤΡΙΑ ΓΕΝΟΥΣ/ΑΡΙΘΜΟΥ. Ο χάρτης είχε 4 μορφές για το «μαύρ-» και μόνο 2 για το
  // «χρυσ-» ⇒ το «Χρυσά με μαύρο σύρμα» έπεφτε στο τελικό fallback και έβγαινε αυτούσιο.
  // Ίδια κλάση με το ασύμμετρο FILENAME_COLOR_PATTERNS του Skroutz (29/07).
  'χρυσό': 'χρυσό', 'χρυσός': 'χρυσό', 'χρυσά': 'χρυσό', 'χρυσή': 'χρυσό',
  'χρυσές': 'χρυσό', 'χρυσοί': 'χρυσό',
  'μαύρη': 'μαύρο', 'μαύρες': 'μαύρο', 'μαύροι': 'μαύρο',
  'ασημένιες': 'ασημί', 'ασημένιοι': 'ασημί',
  'επιχρυσωμένες': 'χρυσό', 'επιχρυσωμένοι': 'χρυσό',
  'οξειδωμένη': 'γκρι', 'οξειδωμένες': 'γκρι', 'οξειδωμένος': 'γκρι', 'οξειδωμένοι': 'γκρι',
  'λευκή': 'λευκό', 'λευκές': 'λευκό', 'λευκός': 'λευκό', 'λευκοί': 'λευκό',
  'μαύρο': 'μαύρο', 'μαύρα': 'μαύρο', 'μαύρος': 'μαύρο', 'μαύρο ανθρακί': 'μαύρο',
  'οξειδωμένο': 'γκρι', 'οξειδωμένα': 'γκρι', 'ανθρακί': 'γκρι',
  // v2.2.1 (04/08/2026) — Η ΤΕΛΕΥΤΑΙΑ ΑΣΥΜΜΕΤΡΙΑ ΤΟΥ v2.2. Ο χάρτης είχε 'μαύρο ανθρακί'
  // (ενικός) αλλά όχι τον πληθυντικό ⇒ με τον κανόνα «μεγαλύτερο κλειδί πρώτα», το
  // «Μαύρα Ανθρακί» έπεφτε στο 'ανθρακί' (7 χαρ, νικά το 'μαύρα' 5 χαρ) και έβγαινε ΓΚΡΙ,
  // ενώ ο ΙΔΙΟΣ ο τίτλος του προϊόντος έλεγε «μαύρα». A/B με τον πραγματικό generator:
  // 1179 → 1181, 0 χαμένες, 0 τίτλοι, 0 τιμές, 6→6 διακριτές τιμές <color>.
  'μαύρα ανθρακί': 'μαύρο',
  'ροζ': 'ροζ', 'ροζ επιχρυσωμένο': 'ροζ', 'ροζ επιχρυσωμένα': 'ροζ', 'ροζ χρυσό': 'ροζ',
  'λευκό': 'λευκό', 'λευκά': 'λευκό',
  'μπλε': 'μπλε', 'πράσινο': 'πράσινο', 'πράσινα': 'πράσινο',
  'κόκκινο': 'κόκκινο', 'κόκκινα': 'κόκκινο', 'μπορντό': 'μπορντό',
  'μωβ': 'μωβ', 'τιρκουάζ': 'τιρκουάζ', 'σομόν': 'σομόν',
  'πολύχρωμο': 'πολύχρωμο', 'πολύχρωμα': 'πολύχρωμο', 'πολύχρωμο σετ': 'πολύχρωμο',
  'silver': 'ασημί', 'gold': 'χρυσό', 'black': 'μαύρο',
};

// Ο χάρτης ως τη v3.2. Χρησιμοποιείται μόνο με GLAMI_OLD_COLOUR=1.
const COLOR_MAP_GREEK_OLD = {
  'ασημένιο': 'ασημί',
  'ασημένια': 'ασημί',
  'ασημένιος': 'ασημί',
  'ασημί': 'ασημί',
  'επιχρυσωμένο': 'χρυσό',
  'επιχρυσωμένα': 'χρυσό',
  'επιχρυσωμένος': 'χρυσό',
  'επιχρυσωμένη': 'χρυσό',
  'επιχυσωμένο': 'χρυσό',  // typo variant
  'χρυσό': 'χρυσό',
  'χρυσός': 'χρυσό',
  'μαύρο': 'μαύρο',
  'μαύρα': 'μαύρο',
  'μαύρος': 'μαύρο',
  'μαύρο ανθρακί': 'μαύρο',
  'οξειδωμένο': 'γκρι',
  'οξειδωμένα': 'γκρι',
  'ανθρακί': 'γκρι',
  'ροζ': 'ροζ',
  'ροζ επιχρυσωμένο': 'ροζ',
  'ροζ επιχρυσωμένα': 'ροζ',
  'ροζ χρυσό': 'ροζ',
  'λευκό': 'λευκό',
  'λευκά': 'λευκό',
  'μπλε': 'μπλε',
  'πράσινο': 'πράσινο',
  'πράσινα': 'πράσινο',
  'κόκκινο': 'κόκκινο',
  'κόκκινα': 'κόκκινο',
  'μπορντό': 'μπορντό',
  'μωβ': 'μωβ',
  'τιρκουάζ': 'τιρκουάζ',
  'σομόν': 'σομόν',
  'πολύχρωμο': 'πολύχρωμο',
  'πολύχρωμα': 'πολύχρωμο',
  'πολύχρωμο σετ': 'πολύχρωμο',
  'silver': 'ασημί',
  'gold': 'χρυσό',
  'black': 'μαύρο',
};

const GLAMI_OLD_COLOUR = process.env.GLAMI_OLD_COLOUR === '1';
const COLOR_MAP_GREEK = GLAMI_OLD_COLOUR ? COLOR_MAP_GREEK_OLD : COLOR_MAP_GREEK_V33;

// Επιλογές που με τη v3.3 θα έβγαιναν σε δική τους καταχώρηση χωρίς δική τους φωτογραφία, με φωτογραφία άλλου χρώματος.
// Δεν βγαίνουν ώσπου να αποκτήσουν: μόλις μπει φωτογραφία στην παραλλαγή, εμφανίζονται μόνες τους.
const GLAMI_WAIT_PHOTO = { '3-daxtylidia-set-fidi': ['Ροζ επιχρυσωμένα με μαύρο'] };
function waitsForOwnPhoto(handle, raws, variants) {
  const w = GLAMI_WAIT_PHOTO[handle];
  return !!(!GLAMI_OLD_COLOUR && Array.isArray(w) && raws.length && raws.every(r => w.includes(r)) && !variants.some(v => v.image_id));
}

// v3.3 (23/12/2026) — ΣΥΝΘΕΤΕΣ ΑΠΟΧΡΩΣΕΙΣ, όπως το BestPrice v2.2 (03/08/2026): χρώμα του ΚΟΣΜΗΜΑΤΟΣ είναι ό,τι γράφει
// πριν από το « με » (μετά έρχεται σύρμα/δέσιμο/πέτρα), και το μακρύτερο κλειδί νικά («ροζ επιχρυσωμένο» πριν από
// «επιχρυσωμένο»). Ως τώρα το «Μαύρο με χρυσό σύρμα» έβγαινε χρυσό και κάθε τιμή > 25 χαρακτήρων γινόταν ασημί.
// Επιστροφή στην παλιά ανάγνωση: GLAMI_OLD_COLOUR=1. ⚠ Όχι αφού γραφτεί η μετονομασία «Χρυσό» → «Επιχρυσωμένο»:
// η παλιά ανάγνωση χάνει τότε 4 καταχωρήσεις.
function getGreekColor(variantColorRaw) {
  if (GLAMI_OLD_COLOUR) return getGreekColorOld(variantColorRaw);
  if (!variantColorRaw) return null;
  if (/\d/.test(variantColorRaw)) return null;
  const rawHead = variantColorRaw.trim().split(/\s+με\s+/)[0].trim() || variantColorRaw.trim();
  const normalized = rawHead.toLowerCase();
  if (normalized.length > 25) return null;
  if (COLOR_MAP_GREEK[normalized]) return COLOR_MAP_GREEK[normalized];
  for (const key of Object.keys(COLOR_MAP_GREEK).sort((a, b) => b.length - a.length)) {
    if (normalized.includes(key)) return COLOR_MAP_GREEK[key];
  }
  return rawHead;
}

function getGreekColorOld(variantColorRaw) {
  if (!variantColorRaw) return null;
  const normalized = variantColorRaw.toLowerCase().trim();
  // Skip values that contain digits (e.g. "3 mehrfarbige manschetten", "2 gold + 1 silber")
  if (/\d/.test(normalized)) return null;
  // Skip long values that are clearly not simple colors
  if (normalized.length > 25) return null;
  if (COLOR_MAP_GREEK[normalized]) return COLOR_MAP_GREEK[normalized];
  // Partial match - only for short values
  for (const [key, val] of Object.entries(COLOR_MAP_GREEK)) {
    if (normalized.includes(key)) return val;
  }
  // Return as-is if we can't map
  return variantColorRaw.trim();
}

// ─── OWNPAGE (25/12/2026) ────────────────────────────────────────────────────────────────────────────────────────────
// Μερικές σελίδες του καταστήματος έχουν ως επιλογή και το σχέδιο ΑΛΛΗΣ σελίδας (πέτρα, μονά ή τριπλά τρίγωνα), με άλλη
// τιμή. Το feed χωρίζει μόνο με το χρώμα, άρα έβγαινε τίτλος και φωτογραφία του ενός με τιμή ή id του άλλου (25/12: 7
// καταχωρήσεις BestPrice, 7 GLAMI, 6 Skroutz). Κάθε τέτοια σελίδα βγάζει ΜΟΝΟ το δικό της σχέδιο. Δεδομένα (κοινά και στα
// τρία feeds): jewelry-own-pages.json, handle → own (κωδικός → φωτογραφίες) και other (ξένοι κωδικοί). Λείπει το αρχείο ⇒ όπως
// πριν, με προειδοποίηση. Kill-switch: FEED_NO_OWNPAGE=1. ⚠ Το ίδιο κείμενο υπάρχει και στις τρεις γεννήτριες.
let OWN_PAGES = {};
if (process.env.FEED_NO_OWNPAGE !== '1') {
  try {
    OWN_PAGES = JSON.parse(fs.readFileSync(path.join(__dirname, 'jewelry-own-pages.json'), 'utf8')).pages || {};
    console.log(`  [OWNPAGE] σελίδες με δικό τους σχέδιο: ${Object.keys(OWN_PAGES).length}`);
  } catch (e) {
    console.error(`  [OWNPAGE] WARNING: jewelry-own-pages.json δεν διαβάζεται (${e.message}) — όπως πριν.`);
  }
}
function ownPageSplit(product) {
  const all = product.variants || [];
  const page = OWN_PAGES[product.handle];
  if (!page || !page.own) return { variants: all, ownPhotos: null };
  const own = page.own, other = page.other || [];
  const skuOf = v => String(v.sku || '').trim();
  const keep = all.filter(v => !other.includes(skuOf(v)));
  if (!keep.length) {
    console.error(`  [OWNPAGE] WARNING: ${product.handle}: μόνο κωδικοί άλλων σελίδων — όπως πριν.`);
    return { variants: all, ownPhotos: null };
  }
  // Κωδικός που δεν γράφει ο πίνακας (μετονομασία, νέο χρώμα) ΜΕΝΕΙ στο feed, με προειδοποίηση· έξω μένουν μόνο οι γνωστοί ξένοι.
  const gone = Object.keys(own).filter(k => !all.some(v => skuOf(v) === k));
  const unknown = [...new Set(keep.map(skuOf).filter(k => !Object.prototype.hasOwnProperty.call(own, k)))];
  if (gone.length || unknown.length) console.error(`  [OWNPAGE] WARNING: ${product.handle}: λείπουν ${gone.join(', ') || '—'} · άγνωστοι ${unknown.map(k => k || '(κενός)').join(', ') || '—'} — ενημέρωσε το jewelry-own-pages.json.`);
  // Η επιλογή που ξεχώριζε τα σχέδια δεν είναι πια επιλογή (αλλιώς θα έβγαινε ως μέγεθος). Το χρώμα μένει πάντα.
  const vals = (list, n) => new Set(list.map(v => ((v.selectedOptions || []).find(o => o.name === n) || {}).value));
  const names = [...new Set(all.flatMap(v => (v.selectedOptions || []).map(o => o.name)))];
  const dead = names.filter(n => !/χρώμα|color|colour/i.test(n) && vals(keep, n).size === 1 && vals(all, n).size > 1);
  // Φωτογραφίες: πρώτα της ίδιας της παραλλαγής, μετά όσες γράφει ο πίνακας για τον κωδικό της. Τίποτα από τη σειρά των αρχείων.
  const file = src => (String(src).split('/').pop() || '').split('?')[0].toLowerCase();
  const ownPhotos = v => {
    const images = product.images || [];
    const main = images.find(i => i.id === v.image_id);
    if (!main) { console.error(`  [OWNPAGE] WARNING: ${product.handle} ${skuOf(v)}: χωρίς δική του φωτογραφία — δεν βγαίνει.`); return []; }
    return [main.src, ...(own[skuOf(v)] || []).map(f => (images.find(i => file(i.src) === f) || {}).src).filter(s => s && s !== main.src)];
  };
  return {
    variants: keep.map(v => ({ ...v, selectedOptions: (v.selectedOptions || []).filter(o => !dead.includes(o.name)) })),
    ownPhotos,
  };
}

// ─── DEFMETAL (25/12/2026) ───────────────────────────────────────────────────────────────────────────────────────────
// Κόσμημα χωρίς επιλογή χρώματος έβγαινε πάντα «ασημί», και τα επιχρυσωμένα και η χάλκινη καρφίτσα 6005. Διαβάζουμε τον
// ΙΔΙΟ πίνακα με το Skroutz (skroutz-jewelry-defaultcolour.json, απαντήσεις Εμμανουέλας 05/10/2026), μόνο για «Χρυσό» και
// «Χάλκινο», δηλαδή όπου αλλάζει το ΜΕΤΑΛΛΟ. Λείπει ο πίνακας ⇒ όπως πριν. Kill-switch: FEED_NO_DEFMETAL=1.
// Η καρφίτσα «ρόδι» (6054) περιμένει απάντηση της Εμμανουέλας (χρυσή ή ασημένια) και μένει όπως ήταν.
const DEFMETAL_WAIT = new Set(['karfitsa-rodi']);
const DEFMETAL = new Map();
if (process.env.FEED_NO_DEFMETAL !== '1') {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(__dirname, 'skroutz-jewelry-defaultcolour.json'), 'utf8'));
    for (const [h, c] of Object.entries((j && j.labels) || {})) {
      if (DEFMETAL_WAIT.has(h)) continue;
      if (c === 'Χρυσό') DEFMETAL.set(h, { color: 'χρυσό', material: 'επιχρυσωμένο ασήμι 925' });
      if (c === 'Χάλκινο') DEFMETAL.set(h, { color: 'χάλκινο', material: 'χαλκός' });
    }
    console.log(`  [DEFMETAL] ${DEFMETAL.size} κοσμήματα χωρίς επιλογή χρώματος, όχι ασημένια`);
  } catch (e) {
    console.error(`  [DEFMETAL] WARNING: skroutz-jewelry-defaultcolour.json δεν διαβάζεται (${e.message}) — όπως πριν.`);
  }
}

// ─── PHOTO GATE (25/12/2026) ─────────────────────────────────────────────────────────────────────────────────────────
// Ίδιος κανόνας με το FEED GATE v3 του BestPrice (Bill 04/09/2026): όταν καμία παραλλαγή ενός χρώματος δεν έχει δική της
// φωτογραφία και το κόσμημα βγαίνει σε πάνω από ένα χρώμα, η πρώτη φωτογραφία δείχνει άλλο χρώμα ⇒ δεν βγαίνει, εκτός αν
// η ετικέτα της Εμμανουέλας (jewelry-photocolor.json) λέει ότι δείχνει ακριβώς αυτό. Kill-switch: GLAMI_NO_GATE=1.
const GATE_LABELS = new Map();
const GATE_COLOUR_TO_LABEL = { 'ασημί': 'Ασημί', 'χρυσό': 'Χρυσό', 'ροζ': 'Ροζ', 'μαύρο': 'Μαύρο', 'πολύχρωμο': 'Πολύχρωμο' };
if (process.env.GLAMI_NO_GATE !== '1') {
  // Χωρίς τις ετικέτες θα έφευγαν σιωπηλά και όσες καταχωρίσεις σώζονται από ετικέτα ⇒ αν το αρχείο δεν διαβαστεί, σταματά με σφάλμα και μένει το προηγούμενο feed.
  const j = JSON.parse(fs.readFileSync(path.join(__dirname, 'jewelry-photocolor.json'), 'utf8'));
  for (const [f, c] of Object.entries((j && j.labels) || j || {})) if (typeof c === 'string' && c !== '__NONE__') GATE_LABELS.set(f, c);
  if (!GATE_LABELS.size) throw new Error('[GATE] jewelry-photocolor.json: καμία ετικέτα, το feed δεν γράφεται');
}
function wrongMetalPhoto(entryGroups, colour, mainImage) {
  if (process.env.GLAMI_NO_GATE === '1' || new Set(Object.values(entryGroups).map(x => x.greekColor)).size < 2) return false;
  const label = GATE_LABELS.get((String(mainImage).split('/').pop() || '').split('?')[0]);
  return !(label && label === GATE_COLOUR_TO_LABEL[colour]);
}

// ============================================
// MATERIAL TRANSLATIONS (for PARAM)
// ============================================

const MATERIAL_TRANSLATIONS = {
  'sterling-silver': 'ασήμι 925',
  'sterling silver': 'ασήμι 925',
  'silver': 'ασήμι 925',
  'silver-1': 'ασήμι 925',
  'gold-1': 'χρυσός',
  'gold': 'χρυσός',
  'pearl': 'μαργαριτάρι',
  'zircon': 'ζιργκόν',
  'ασήμι': 'ασήμι 925',
  'ασήμι 925': 'ασήμι 925',
};

function translateMaterial(materialStr) {
  if (!materialStr) return 'ασήμι 925';
  // Shopify metaobject references come as GID arrays - skip them
  if (materialStr.includes('gid://shopify/')) return null;
  const materials = materialStr.split(';').map(m => m.trim().toLowerCase());
  const translated = [];
  for (const mat of materials) {
    const val = MATERIAL_TRANSLATIONS[mat] || mat;
    if (!translated.includes(val)) translated.push(val);
  }
  return translated.length > 0 ? translated.join(', ') : 'ασήμι 925';
}

// ============================================
// HELPER FUNCTIONS
// ============================================

function stripHtml(html) {
  if (!html) return '';
  return html.replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeXml(str) {
  if (!str) return '';
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function buildProductUrl(handle, variantId) {
  return `https://${DOMAIN}/products/${handle}?variant=${variantId}`;
}

function buildProductUrlBase(handle) {
  return `https://${DOMAIN}/products/${handle}`;
}

function getGender(productType, title) {
  const type = (productType || '').toLowerCase();
  const t = (title || '').toLowerCase();
  if (type.includes('ανδρικ') || t.includes('ανδρικ')) return 'male';
  if (type.includes('γυναικ') || t.includes('γυναικ')) return 'female';
  return 'female'; // Default for jewelry
}

// ============================================
// HTTPS REQUEST HELPERS
// ============================================

// Detect CI environment for cooldown
const IS_CI = !!(process.env.CI || process.env.GITHUB_ACTIONS);

function httpsRequest(options, postData = null) {
  return new Promise((resolve, reject) => {
    const req = https.request(options, (res) => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        try {
          const data = Buffer.concat(chunks).toString('utf8');
          resolve({ data: JSON.parse(data), statusCode: res.statusCode, headers: res.headers });
        } catch (e) {
          reject(new Error(`Parse error: ${e.message}`));
        }
      });
    });
    req.on('error', reject);
    if (postData) req.write(postData);
    req.end();
  });
}

async function graphqlRequest(query, retries = 5) {
  const options = {
    hostname: SHOPIFY_STORE,
    path: `/admin/api/${API_VERSION}/graphql.json`,
    method: 'POST',
    headers: {
      'X-Shopify-Access-Token': ACCESS_TOKEN,
      'Content-Type': 'application/json'
    }
  };
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const result = await httpsRequest(options, JSON.stringify({ query }));
      // Handle throttle (429 or cost exceeded)
      if (result.statusCode === 429 || (result.data && result.data.errors &&
          JSON.stringify(result.data.errors).includes('Throttled'))) {
        const wait = (attempt + 1) * 4000;
        console.log(`   Throttled, waiting ${wait / 1000}s (attempt ${attempt + 1}/${retries})...`);
        await new Promise(r => setTimeout(r, wait));
        continue;
      }
      return result;
    } catch (e) {
      if (attempt < retries) {
        const wait = (attempt + 1) * 4000;
        console.log(`   Request error: ${e.message}, retrying in ${wait / 1000}s...`);
        await new Promise(r => setTimeout(r, wait));
      } else {
        throw e;
      }
    }
  }
  throw new Error('Max retries exceeded for GraphQL request');
}

// ============================================
// FETCH ALL ACTIVE PRODUCTS (GraphQL)
// ============================================

async function fetchProducts() {
  let incomplete = null;   // γιατί σταμάτησε η ανάγνωση πριν το τέλος
  console.log('Fetching ALL active products from Shopify...\n');

  const allProducts = [];
  let cursor = null;
  let page = 1;

  while (true) {
    const afterClause = cursor ? `, after: "${cursor}"` : '';

    const query = `{
      products(first: 50, query: "status:active"${afterClause}) {
        pageInfo { hasNextPage endCursor }
        edges {
          node {
            id title handle descriptionHtml productType vendor tags onlineStoreUrl
            images(first: 10) { edges { node { id url } } }
            options { id name optionValues { id name } }
            variants(first: 100) {
              edges {
                node {
                  id sku price compareAtPrice inventoryQuantity barcode
                  image { id url }
                  selectedOptions { name value }
                  inventoryItem { measurement { weight { value unit } } }
                }
              }
            }
            colorPattern: metafield(namespace: "shopify", key: "color-pattern") { value }
            material: metafield(namespace: "shopify", key: "jewelry-material") { value }
            materialGS: metafield(namespace: "mm-google-shopping", key: "material") { value }
            targetGender: metafield(namespace: "shopify", key: "target-gender") { value }
          }
        }
      }
    }`;

    try {
      const { data } = await graphqlRequest(query);
      if (!data.errors && !data.data?.products?.pageInfo) data.errors = [{ message: 'answer without products' }];   // 25/12/2026: όχι «τέλος καταλόγου»
      if (data.errors) {
        console.error('GraphQL errors:', data.errors);
        incomplete = 'page ' + page + ': ' + (data.errors[0]?.message || 'GraphQL error');
        break;
      }

      const products = data.data?.products?.edges || [];
      products.forEach(({ node }) => {
        const product = {
          id: node.id.replace('gid://shopify/Product/', ''),
          gid: node.id,
          title: node.title,
          handle: node.handle,
          onlineStoreUrl: node.onlineStoreUrl,
          body_html: node.descriptionHtml,
          product_type: node.productType,
          vendor: node.vendor,
          tags: node.tags || [],
          metafields: {
            color: node.colorPattern?.value || null,
            material: node.material?.value || null,
            materialGS: node.materialGS?.value || null,
            gender: node.targetGender?.value || null,
          },
          images: (node.images?.edges || []).map(e => ({
            id: e.node.id.replace('gid://shopify/ProductImage/', ''),
            src: e.node.url
          })),
          options: (node.options || []).map(o => ({
            name: o.name,
            values: (o.optionValues || []).map(v => v.name)
          })),
          variants: (node.variants?.edges || []).map(e => ({
            id: e.node.id.replace('gid://shopify/ProductVariant/', ''),
            gid: e.node.id,
            sku: e.node.sku,
            price: e.node.price,
            compare_at_price: e.node.compareAtPrice,
            inventory_quantity: e.node.inventoryQuantity,
            barcode: e.node.barcode,
            image_id: e.node.image?.id?.replace('gid://shopify/ProductImage/', ''),
            title: e.node.selectedOptions.map(o => o.value).join(' / '),
            selectedOptions: e.node.selectedOptions
          }))
        };
        // 25/12/2026: διαβάζονται οι 10 πρώτες φωτογραφίες κάθε κοσμήματος. Η φωτογραφία μιας παραλλαγής που είναι πιο κάτω έλειπε, και
        // έβγαινε στη θέση της η πρώτη του κοσμήματος, συχνά άλλο μέταλλο (24 καταχωρήσεις). Τώρα προστίθεται. Διακόπτης: GLAMI_NO_OWNIMG=1.
        if (process.env.GLAMI_NO_OWNIMG !== '1') for (const { node: v } of node.variants?.edges || []) {
          const id = v.image?.id?.replace('gid://shopify/ProductImage/', '');
          if (id && v.inventoryQuantity > 0 && v.image.url && !product.images.some(i => i.id === id)) product.images.push({ id, src: v.image.url });
        }
        allProducts.push(product);
      });

      console.log(`   Page ${page}: ${products.length} products (Total: ${allProducts.length})`);
      const pageInfo = data.data?.products?.pageInfo;
      if (!pageInfo?.hasNextPage) break;
      cursor = pageInfo.endCursor;
      page++;
      // CI needs longer cooldown to avoid throttle across multiple feed scripts
      await new Promise(r => setTimeout(r, IS_CI ? 1500 : 300));
    } catch (error) {
      console.error(`Error: ${error.message}`);
      incomplete = 'page ' + page + ': ' + error.message;
      break;
    }
  }

  console.log(`\nTotal products fetched: ${allProducts.length}\n`);
  // 24/12/2026: μισός κατάλογος = κανένα νέο αρχείο. Μένει το προηγούμενο, πλήρες (το βήμα έχει continue-on-error). Πριν γραφόταν αρχείο με όσα προϊόντα
  // είχαν διαβαστεί, και τα υπόλοιπα χάνονταν από το κανάλι ως τον επόμενο γύρο. Διακόπτης: FEED_ALLOW_PARTIAL=1.
  if (incomplete && process.env.FEED_ALLOW_PARTIAL !== '1') throw new Error(`INCOMPLETE CATALOGUE (${allProducts.length} products read, ${incomplete}) — no feed written, the previous file stays`);
  return allProducts;
}

// ============================================
// EXTRACT VARIANT COLOR
// ============================================

function extractVariantColor(selectedOptions) {
  if (!selectedOptions) return null;
  // v3.2 (2026-08-24) — ΠΡΩΤΑ ο ΑΚΡΙΒΗΣ άξονας χρώματος (προσθετικό, ο παλιός βρόχος μένει).
  // Ένα ΣΥΝΘΕΤΟ όνομα («Επίλεξε νούμερο και χρώμα») ΔΕΝ χαρακτηρίζει τον άξονα και δεν
  // επιτρέπεται να ΣΚΙΑΣΕΙ τον γνήσιο «Χρώμα» που έρχεται μετά. Μετρημένο 24/08/2026:
  // 1 προϊόν σε 464 (daxtylidi-kokkini-paparouna) έχανε ΟΛΟΚΛΗΡΗ την επιχρυσωμένη εκδοχή
  // σε ΚΑΙ ΤΑ ΤΡΙΑ κανάλια. A/B: +1 καταχώρηση, 0 αλλαγές αλλού.
  for (const opt of selectedOptions) {
    const exact = (opt.name || '').toLowerCase().trim();
    if (exact === 'χρώμα' || exact === 'χρώμα μετάλλου' || exact === 'color' || exact === 'colour') {
      return opt.value;
    }
  }
  for (const opt of selectedOptions) {
    const name = (opt.name || '').toLowerCase();
    if (name.includes('χρώμα') || name.includes('color') || name.includes('colour')
        || name === 'χρώμα μετάλλου') {
      return opt.value;
    }
  }
  // If only one option, check if its value is an EXACT color match (not partial)
  if (selectedOptions.length === 1) {
    const val = selectedOptions[0].value.toLowerCase().trim();
    if (COLOR_MAP_GREEK[val]) return selectedOptions[0].value;
  }
  return null;
}

// ============================================
// EXTRACT VARIANT SIZE
// ============================================

function extractVariantSize(selectedOptions) {
  if (!selectedOptions) return null;
  for (const opt of selectedOptions) {
    const name = (opt.name || '').toLowerCase();
    if (name.includes('μέγεθος') || name.includes('size') || name.includes('νούμερο')) {
      return opt.value;
    }
  }
  return null;
}

// ============================================
// EXTRACT SECOND OPTION (Μονό/Ζευγάρι split)
// ============================================

const SPLITTING_VALUES = [
  'μονό', 'ζευγάρι', 'ζεύγος',
  'αριστερό', 'δεξί', 'αριστερά', 'δεξιά',
  'pair', 'single', 'left', 'right',
];

function extractSecondOption(selectedOptions) {
  if (!selectedOptions) return null;
  for (const opt of selectedOptions) {
    const name = (opt.name || '').toLowerCase();
    if (name.includes('χρώμα') || name.includes('color') || name.includes('colour')
        || name === 'χρώμα μετάλλου') continue;
    if (name.includes('μέγεθος') || name.includes('size') || name.includes('νούμερο')) continue;
    const val = (opt.value || '').toLowerCase().trim();
    if (SPLITTING_VALUES.includes(val)) {
      return opt.value;
    }
  }
  return null;
}

// ============================================
// XML FEED GENERATION FOR GLAMI (v3.0 — color × secondOption grouped)
// ============================================

function generateGlamiFeed(products) {
  console.log('Generating GLAMI XML feed for Greece (v3.0 — color × secondOption)...\n');

  const items = [];
  const stats = {
    totalProducts: 0,
    inStock: 0,
    outOfStock: 0,
    noImage: 0,
    feedEntries: 0,
    withColor: 0,
    withMaterial: 0,
    withSize: 0,
    withDescription: 0,
    withSalePrice: 0,
    withBarcode: 0,
    withSizeVariations: 0,
    categoryBreakdown: {},
    unmappedTypes: {},
    colorBreakdown: {},
    sampleItems: []
  };

  products.forEach(product => {
    // Skip gift cards - not relevant for GLAMI
    if ((product.product_type || '').toLowerCase().includes('gift card')) return;

    // Skip products NOT published to the Online Store (status:active but unpublished
    // → /products/{handle} 404s on the storefront). Prevents dead GLAMI URLs.
    if (!product.onlineStoreUrl) { stats.skippedUnpublished = (stats.skippedUnpublished || 0) + 1; return; }

    stats.totalProducts++;
    const { variants, ownPhotos: _ownPhotos } = ownPageSplit(product);
    const images = product.images || [];
    const mainImage = images[0]?.src || '';

    if (!mainImage) {
      stats.noImage++;
      return;
    }

    // Product-level data
    const description = stripHtml(product.body_html);
    const glamiCategory = getGlamiCategory(product.product_type);
    // Try mm-google-shopping material (readable text) first, then shopify metaobject (may be GID)
    const material = translateMaterial(product.metafields?.materialGS)
      || translateMaterial(product.metafields?.material)
      || 'ασήμι 925';

    // Track categories
    stats.categoryBreakdown[glamiCategory] = (stats.categoryBreakdown[glamiCategory] || 0) + 1;
    if (glamiCategory === DEFAULT_GLAMI_CATEGORY && product.product_type) {
      stats.unmappedTypes[product.product_type] = (stats.unmappedTypes[product.product_type] || 0) + 1;
    }

    // Alternative images (skip first = main image)
    const altImages = images.slice(1, 14).map(img => img.src);

    // ═══════════════════════════════════════════════════════════
    // GROUP VARIANTS BY COLOR × SECOND OPTION (v3.0)
    // ═══════════════════════════════════════════════════════════
    const hasSecondOption = variants.some(v => extractSecondOption(v.selectedOptions) !== null);
    const entryGroups = {};

    variants.forEach(variant => {
      if (variant.inventory_quantity <= 0) {
        stats.outOfStock++;
        return;
      }
      stats.inStock++;

      const variantColorRaw = extractVariantColor(variant.selectedOptions);
      const variantSize = extractVariantSize(variant.selectedOptions);
      const greekColor = getGreekColor(variantColorRaw);

      const colorKey = greekColor || '_default_';
      const secondOpt = hasSecondOption ? (extractSecondOption(variant.selectedOptions) || null) : null;
      const groupKey = secondOpt ? `${colorKey}|||${secondOpt}` : colorKey;

      if (!entryGroups[groupKey]) {
        entryGroups[groupKey] = {
          greekColor: greekColor || 'ασημί',
          rawColor: variantColorRaw || null,
          secondOption: secondOpt,
          representativeVariant: variant,
          variants: [],
          sizes: [],
          lowestPrice: parseFloat(variant.price),
          highestCompareAt: variant.compare_at_price ? parseFloat(variant.compare_at_price) : null,
        };
      }

      const group = entryGroups[groupKey];
      group.variants.push(variant);

      if (variantSize && !group.sizes.includes(variantSize)) {
        group.sizes.push(variantSize);
      }

      const price = parseFloat(variant.price);
      if (price < group.lowestPrice) {
        group.lowestPrice = price;
        group.representativeVariant = variant;
      }

      if (variant.compare_at_price) {
        const cap = parseFloat(variant.compare_at_price);
        if (!group.highestCompareAt || cap > group.highestCompareAt) {
          group.highestCompareAt = cap;
        }
      }
    });

    // Pre-compute image ranges per color group (v3.0 — color-correct images)
    const allVariantImageIds = new Set();
    for (const group of Object.values(entryGroups)) {
      for (const v of group.variants) {
        if (v.image_id) allVariantImageIds.add(v.image_id);
      }
    }
    const variantImageIndices = [];
    images.forEach((img, idx) => {
      if (allVariantImageIds.has(img.id)) {
        variantImageIndices.push({ id: img.id, idx });
      }
    });
    variantImageIndices.sort((a, b) => a.idx - b.idx);
    const imageRangeByVariantImageId = {};
    for (let i = 0; i < variantImageIndices.length; i++) {
      const start = variantImageIndices[i].idx;
      const end = i + 1 < variantImageIndices.length
        ? variantImageIndices[i + 1].idx
        : images.length;
      imageRangeByVariantImageId[variantImageIndices[i].id] = images.slice(start, end);
    }

    // ═══════════════════════════════════════════════════════════
    // BUILD 1 SHOPITEM PER ENTRY GROUP (color × secondOption)
    // ═══════════════════════════════════════════════════════════
    const groupKeys = Object.keys(entryGroups);
    const hasMultipleEntries = groupKeys.length > 1;

    groupKeys.forEach(groupKey => {
      const group = entryGroups[groupKey];
      const repVariant = group.representativeVariant;
      const _peRaws = photoExclRaws(group.variants);
      if (isDroppedEntry(product.handle, _peRaws)) { stats.photoExclDropped = (stats.photoExclDropped || 0) + 1; return; }
      if (waitsForOwnPhoto(product.handle, _peRaws, group.variants)) { stats.waitPhoto = (stats.waitPhoto || 0) + 1; return; }
      if (!group.variants.some(v => v.image_id && images.some(i => i.id === v.image_id)) && wrongMetalPhoto(entryGroups, group.greekColor, mainImage)) { stats.gateDropped = (stats.gateDropped || 0) + 1; return; }
      stats.feedEntries++;

      // Stats
      stats.withColor++;
      if (group.sizes.length > 0) stats.withSize++;
      if (description) stats.withDescription++;
      if (repVariant.barcode) stats.withBarcode++;

      // Track color breakdown
      stats.colorBreakdown[group.greekColor] = (stats.colorBreakdown[group.greekColor] || 0) + 1;

      // Color-correct images (v3.0): use variant boundary heuristic
      const groupImageIds = new Set(
        group.variants.map(v => v.image_id).filter(Boolean)
      );

      let variantImage;
      let altImages;

      if (groupImageIds.size > 0) {
        const colorImages = [];
        const seen = new Set();
        for (const imgId of groupImageIds) {
          const range = imageRangeByVariantImageId[imgId] || [];
          for (const img of range) {
            if (!seen.has(img.id)) {
              seen.add(img.id);
              colorImages.push(img);
            }
          }
        }
        variantImage = colorImages[0]?.src || mainImage;
        altImages = colorImages
          .map(img => img.src)
          .filter(src => src !== variantImage)
          .slice(0, 14);
        { const _n = altImages.length; altImages = altImages.filter(src => !isPackagingImage(src)); stats.pkgFiltered = (stats.pkgFiltered || 0) + (_n - altImages.length); }
        { const _n = altImages.length; altImages = altImages.filter(src => !isExcludedExtra(product.handle, _peRaws, src)); stats.photoExclRemoved = (stats.photoExclRemoved || 0) + (_n - altImages.length); }
      } else {
        variantImage = mainImage;
        altImages = [];
      }

      const _op = _ownPhotos ? _ownPhotos(repVariant) : null;   // OWNPAGE
      if (_op) { if (!_op.length) { stats.noImage++; return; } variantImage = _op[0]; altImages = _op.slice(1); }

      // DEFMETAL: μόνο όταν δεν υπάρχει επιλογή χρώματος.
      const _dm = groupKey.split('|||')[0] === '_default_' ? DEFMETAL.get(product.handle) : null;
      const emitColor = _dm ? _dm.color : group.greekColor;
      const emitMaterial = _dm ? _dm.material : material;

      // URLs
      const productUrl = _ownPhotos ? buildProductUrl(product.handle, repVariant.id) : buildProductUrlBase(product.handle);   // OWNPAGE
      const variantUrl = buildProductUrl(product.handle, repVariant.id);

      // Price
      const price = group.lowestPrice;
      const hasSalePrice = group.highestCompareAt && group.highestCompareAt > price;
      if (hasSalePrice) stats.withSalePrice++;

      // PRODUCTNAME: include color if multiple entries, add second option label
      let productName = product.title;
      if (hasMultipleEntries && group.rawColor) {
        const colorSuffix = group.rawColor;
        if (!productName.toLowerCase().includes(colorSuffix.toLowerCase())) {
          productName = `${productName} - ${colorSuffix}`;
        }
      }
      if (group.secondOption) {
        productName = `${productName} ${group.secondOption}`;
      }

      // ── monofix (18/08/2026) ────────────────────────────────────────────────
      // Το «Σετ από N» ΔΕΝ πρέπει να μπαίνει σε ΜΟΝΟ κομμάτι: στο 3-daxtylidia-set-mpilies
      // τρεις παραλλαγές «Μονό…» (44 €) διαφημίζονταν ως «Σετ από 3 …» δίπλα στο γνήσιο σετ
      // (74 €) — ο πελάτης διάβαζε «ίδιο σετ, 30 € φθηνότερα».
      // Το ίδιο ελάττωμα θεραπεύτηκε 17-18/08 σε Skroutz + BestPrice μέσω του ΚΟΙΝΟΥ
      // skroutz-title-builder-v35· ο GLAMI χτίζει τον τίτλο ΜΟΝΟΣ του (product.title + χρώμα),
      // οπότε χρειάζεται δικό του guard.
      // ⚠ Ελληνικά: ΠΟΤΕ \b (είναι [A-Za-z0-9_]) → Unicode lookahead.
      // Kill-switch: GLAMI_NO_MONOFIX=1 ⇒ byte-identical με την προηγούμενη έκδοση.
      if (!process.env.GLAMI_NO_MONOFIX) {
        const SET_PREFIX = /^\s*Σετ από\s+(?:\d+|δύο|τρία|τέσσερα)\s+/iu;
        const IS_SINGLE = /μον[όήο](?![\p{L}])/iu;
        if (IS_SINGLE.test(group.rawColor || '') && SET_PREFIX.test(productName)) {
          // Ενικός ΜΟΝΟ από ρητό χάρτη — άγνωστη λέξη μένει ως έχει (καμία εφεύρεση ελληνικών).
          const SINGULAR = {
            'δαχτυλίδια': 'Δαχτυλίδι', 'σκουλαρίκια': 'Σκουλαρίκι', 'βραχιόλια': 'Βραχιόλι',
            'κολιέ': 'Κολιέ', 'μενταγιόν': 'Μενταγιόν', 'καρφίτσες': 'Καρφίτσα',
          };
          productName = productName.replace(SET_PREFIX, '');
          productName = productName.replace(/^(\p{L}+)/u, (w) => SINGULAR[w.toLowerCase()] || w);
          stats.monofixApplied = (stats.monofixApplied || 0) + 1;
        }
      }

      productName = productName.substring(0, 200);

      // Collect sample items for validation
      if (stats.sampleItems.length < 10) {
        stats.sampleItems.push({
          itemId: repVariant.id,
          groupId: product.id,
          name: productName.substring(0, 60),
          color: group.greekColor,
          sizes: group.sizes.length,
          variants: group.variants.length,
          category: glamiCategory,
          price: price
        });
      }

      // ═══════════════════════════════════════════════════════════
      // BUILD GLAMI XML SHOPITEM
      // ═══════════════════════════════════════════════════════════

      let item = `  <SHOPITEM>`;

      // MANDATORY fields
      item += `\n    <ITEM_ID>${escapeXml(repVariant.id)}</ITEM_ID>`;
      item += `\n    <PRODUCTNAME><![CDATA[${productName}]]></PRODUCTNAME>`;
      item += `\n    <URL>${escapeXml(productUrl)}</URL>`;
      item += `\n    <IMGURL>${escapeXml(variantImage)}</IMGURL>`;
      item += `\n    <PRICE_VAT>${price}</PRICE_VAT>`;
      item += `\n    <MANUFACTURER><![CDATA[${BRAND}]]></MANUFACTURER>`;
      item += `\n    <CATEGORYTEXT><![CDATA[${glamiCategory}]]></CATEGORYTEXT>`;

      // STRONGLY RECOMMENDED fields
      if (description) {
        item += `\n    <DESCRIPTION><![CDATA[${description.substring(0, 65535)}]]></DESCRIPTION>`;
      }

      // ITEMGROUP_ID — groups color variants of the same product
      // v3.2 (2026-08-24): εκπέμπεται σε ΚΑΘΕ καταχώρηση — το GLAMI το ζήτησε γραπτώς
      // (20/08/2026). Κρατάμε product.id ΠΑΝΤΟΥ ώστε το group id να ΜΗΝ αλλάζει όταν ένα
      // προϊόν αποκτήσει δεύτερη απόχρωση (συνθετικό control: το ITEM_ID ΜΕΤΟΝΟΜΑΖΕΤΑΙ).
      item += `\n    <ITEMGROUP_ID>${escapeXml(product.id)}</ITEMGROUP_ID>`;

      // Alternative images (v3.0: color-correct only)
      altImages.forEach(img => {
        item += `\n    <IMGURL_ALTERNATIVE>${escapeXml(img)}</IMGURL_ALTERNATIVE>`;
      });

      // URL_SIZE (variant-specific URL)
      item += `\n    <URL_SIZE>${escapeXml(variantUrl)}</URL_SIZE>`;

      // PARAM: color — ALWAYS present (mandatory for GLAMI variant grouping)
      item += `\n    <PARAM>`;
      item += `\n      <PARAM_NAME>χρώμα</PARAM_NAME>`;
      item += `\n      <VAL>${escapeXml(emitColor)}</VAL>`;
      item += `\n    </PARAM>`;

      // PARAM: size — comma-separated sizes if multiple, single if one
      if (group.sizes.length > 0) {
        stats.withSizeVariations++;
        item += `\n    <PARAM>`;
        item += `\n      <PARAM_NAME>μέγεθος</PARAM_NAME>`;
        item += `\n      <VAL>${escapeXml(group.sizes.join(', '))}</VAL>`;
        item += `\n    </PARAM>`;
        // PARAM: size_system (GLAMI recommended) — ONLY when every size is an EU
        // ring-size number (44-75). Chain/wrist lengths in cm are NOT a size system.
        const allEuRingSizes = group.sizes.every(s => /^\d{2}$/.test(String(s).trim()) && +String(s).trim() >= 44 && +String(s).trim() <= 75);
        if (allEuRingSizes) {
          stats.withSizeSystem = (stats.withSizeSystem || 0) + 1;
          item += `\n    <PARAM>`;
          item += `\n      <PARAM_NAME>size_system</PARAM_NAME>`;
          item += `\n      <VAL>EU</VAL>`;
          item += `\n    </PARAM>`;
        }
      }

      // PARAM: material
      if (material) {
        stats.withMaterial++;
        item += `\n    <PARAM>`;
        item += `\n      <PARAM_NAME>υλικό</PARAM_NAME>`;
        item += `\n      <VAL><![CDATA[${emitMaterial}]]></VAL>`;
        item += `\n    </PARAM>`;
      }

      // PARAM: style
      item += `\n    <PARAM>`;
      item += `\n      <PARAM_NAME>στιλ</PARAM_NAME>`;
      item += `\n      <VAL>χειροποίητο</VAL>`;
      item += `\n    </PARAM>`;

      // DELIVERY_DATE: 0 = in stock
      item += `\n    <DELIVERY_DATE>0</DELIVERY_DATE>`;

      // DELIVERY (GLAMI recommended): free courier shipping in Greece
      // (verified on the live storefront shipping page: «Δωρεάν μεταφορικά»)
      item += `\n    <DELIVERY>`;
      item += `\n      <DELIVERY_ID>ACS</DELIVERY_ID>`;
      item += `\n      <DELIVERY_PRICE>0</DELIVERY_PRICE>`;
      item += `\n    </DELIVERY>`;

      // GTIN (EAN barcode) if available
      if (repVariant.barcode && /^\d{8,18}$/.test(repVariant.barcode)) {
        item += `\n    <GTIN>${repVariant.barcode}</GTIN>`;
      }

      item += `\n  </SHOPITEM>`;
      items.push(item);
    });
  });

  // Print stats
  console.log('   Feed Statistics:');
  console.log(`      Total products: ${stats.totalProducts}`);
  console.log(`      In-stock variants: ${stats.inStock}`);
  console.log(`      Out-of-stock variants (skipped): ${stats.outOfStock}`);
  console.log(`      Products without image (skipped): ${stats.noImage}`);
  console.log(`      Feed entries (color-grouped): ${stats.feedEntries}`);
  console.log(`      With color: ${stats.withColor} (100%)`);
  console.log(`      With material: ${stats.withMaterial}`);
  console.log(`      With size: ${stats.withSize}`);
  console.log(`      With size variations: ${stats.withSizeVariations}`);
  console.log(`      With description: ${stats.withDescription}`);
  console.log(`      With sale price: ${stats.withSalePrice}`);
  console.log(`      With barcode (GTIN): ${stats.withBarcode}`);
  console.log(`      PKGFILTER removed: ${stats.pkgFiltered || 0} (φωτογραφίες συσκευασίας έξω από IMGURL_ALTERNATIVE)`);
  console.log(`      PHOTOEXCL removed: ${stats.photoExclRemoved || 0} (επιπλέον φωτογραφίες άλλης απόχρωσης)`);
  console.log(`      PHOTOEXCL dropped: ${stats.photoExclDropped || 0} (καταχωρήσεις χωρίς φωτογραφία του χρώματός τους)`);
  console.log('');

  if (Object.keys(stats.colorBreakdown).length > 0) {
    console.log('   Color Breakdown:');
    Object.entries(stats.colorBreakdown).sort((a, b) => b[1] - a[1]).forEach(([color, count]) => {
      console.log(`      ${color}: ${count} entries`);
    });
    console.log('');
  }

  if (Object.keys(stats.categoryBreakdown).length > 0) {
    console.log('   Category Breakdown:');
    Object.entries(stats.categoryBreakdown).sort((a, b) => b[1] - a[1]).forEach(([cat, count]) => {
      const shortCat = cat.split(' | ').pop();
      console.log(`      ${shortCat}: ${count} products`);
    });
    console.log('');
  }

  if (Object.keys(stats.unmappedTypes).length > 0) {
    console.log('   WARNING - Unmapped product types (using fallback category):');
    Object.entries(stats.unmappedTypes).forEach(([type, count]) => {
      console.log(`      "${type}": ${count} products`);
    });
    console.log('');
  }

  // Build final XML - GLAMI format (not RSS)
  const xml = `<?xml version="1.0" encoding="utf-8"?>\n<SHOP>\n${items.join('\n')}\n</SHOP>`;

  return { xml, stats };
}

// ============================================
// VALIDATION HELPER
// ============================================

function printValidationInfo(stats) {
  console.log(`\n${'='.repeat(60)}`);
  console.log('VALIDATION INFO - Compare with GLAMI piXel');
  console.log(`${'='.repeat(60)}\n`);

  console.log('Sample entries (color-grouped) - ITEM_IDs must match GLAMI piXel:\n');
  stats.sampleItems.forEach((sample, i) => {
    console.log(`   ${i + 1}. ITEM_ID: ${sample.itemId}`);
    console.log(`      ITEMGROUP_ID: ${sample.groupId}`);
    console.log(`      Name: ${sample.name}...`);
    console.log(`      Color: ${sample.color}`);
    console.log(`      Sizes: ${sample.sizes || 0} | Variants in group: ${sample.variants}`);
    console.log(`      Category: ${sample.category.split(' | ').pop()}`);
    console.log(`      Price: ${sample.price} EUR`);
    console.log('');
  });

  console.log('GLAMI piXel Integration:');
  console.log('   The ITEM_ID in the feed = representative Shopify Variant ID');
  console.log('   The piXel sends the current variant ID — GLAMI matches via ITEMGROUP_ID');
  console.log('   ITEM_ID format: Shopify Variant ID (numeric)');
  console.log('');
}

// ============================================
// MAIN EXECUTION
// ============================================

async function generateFeed(options = {}) {
  console.log(`\n${'='.repeat(60)}`);
  console.log('GLAMI PRODUCT FEED GENERATOR v3.0 (color × secondOption)');
  console.log(`${'='.repeat(60)}`);
  console.log(`   Target: Greece (${DOMAIN})`);
  console.log(`   Currency: EUR`);
  console.log(`   Filter: ALL active products`);
  console.log(`${'='.repeat(60)}\n`);

  // Fetch products
  const products = await fetchProducts();
  if (products.length === 0) {
    console.error('No active products found!');
    return;
  }

  // Generate feed
  const { xml, stats } = generateGlamiFeed(products);

  // Ensure output directory exists
  if (!fs.existsSync(OUTPUT_DIR)) {
    fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  }

  // Write files
  const filename = 'glami-gr.xml';
  const filepath = path.join(OUTPUT_DIR, filename);
  fs.writeFileSync(filepath, xml, 'utf8');

  // Also write dated version
  const date = new Date().toISOString().split('T')[0];
  const datedFilename = `glami-gr-${date}.xml`;
  const datedFilepath = path.join(OUTPUT_DIR, datedFilename);
  fs.writeFileSync(datedFilepath, xml, 'utf8');

  console.log(`\nFeed saved:`);
  console.log(`   ${filepath}`);
  console.log(`   ${datedFilepath}`);
  console.log(`\nSummary: ${stats.inStock} items in feed\n`);

  // Print validation info if requested
  if (options.validate) {
    printValidationInfo(stats);
  }

  return { filepath, stats };
}

// CLI
const args = process.argv.slice(2);
const options = {
  validate: args.includes('--validate') || args.includes('-v')
};

generateFeed(options).catch(e => { console.error(e); process.exitCode = 1; });
