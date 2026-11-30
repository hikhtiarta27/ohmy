// PII detectors for Sable. Each finder takes the text of one page and returns [start, end] ranges.
// Everything runs in the browser. Add a category by adding one object to CATEGORIES.
// Array order is also the order matches claim text: an earlier category wins when two overlap.
// `on: true` means the category starts as a chip; every other one is found by searching.
(() => {
  const luhn = d => {
    let sum = 0, alt = false;
    for (let i = d.length - 1; i >= 0; i--) {
      let n = +d[i];
      if (alt) { n *= 2; if (n > 9) n -= 9; }
      sum += n; alt = !alt;
    }
    return sum % 10 === 0;
  };
  const mod97 = iban => {
    const digits = (iban.slice(4) + iban.slice(0, 4)).replace(/[A-Z]/g, c => c.charCodeAt(0) - 55);
    let r = 0;
    for (const ch of digits) r = (r * 10 + +ch) % 97;
    return r === 1;
  };
  const ranges = (re, str, ok = () => true) =>
    [...str.matchAll(re)].filter(m => ok(m)).map(m => [m.index, m.index + m[0].length]);
  // Same, but only the first capture group (for "Account no: 123456": redact the number, keep the label).
  const group1 = (re, str, ok = () => true) =>
    [...str.matchAll(re)].filter(m => m.indices && m.indices[1] && ok(m)).map(m => [m.indices[1][0], m.indices[1][1]]);
  // Several patterns can hit the same text; keep the first of any overlapping pair.
  const uniq = list => {
    const out = [];
    for (const r of [...list].sort((a, b) => a[0] - b[0] || b[1] - a[1]))
      if (!out.length || r[0] >= out[out.length - 1][1]) out.push(r);
    return out;
  };
  // Match a label in any letter case (the rest of the pattern stays case-sensitive).
  const ci = w => w.replace(/[a-z]/gi, c => `[${c.toLowerCase()}${c.toUpperCase()}]`).replace(/\[ \]/g, String.raw`\s+`);

  // English and Indonesian month names
  const MONTHS = 'Jan(?:uary|uari)?|Feb(?:ruary|ruari)?|Mar(?:ch|et)?|Apr(?:il)?|Ma[iy]|Mei|Jun(?:e|i)?|Jul(?:y|i)?|Agu(?:stus)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|O[ck]t(?:ober)?|Nov(?:ember)?|Nop(?:ember)?|Des(?:ember)?|Dec(?:ember)?';
  const DATE_SRC = [
    String.raw`(?<!\d)(?:0?[1-9]|1[0-2])[\/.-](?:0?[1-9]|[12]\d|3[01])[\/.-](?:19|20)\d{2}(?!\d)`,
    String.raw`(?<!\d)(?:0?[1-9]|[12]\d|3[01])[\/.-](?:0?[1-9]|1[0-2])[\/.-](?:19|20)\d{2}(?!\d)`,
    String.raw`(?<!\d)(?:19|20)\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])(?!\d)`,
    String.raw`\b(?:${MONTHS})\.? (?:0?[1-9]|[12]\d|3[01])(?:st|nd|rd|th)?,? (?:19|20)\d{2}\b`,
    String.raw`\b(?:0?[1-9]|[12]\d|3[01])(?:st|nd|rd|th)? (?:${MONTHS})\.?,? (?:19|20)\d{2}\b`,
  ].join('|');

  // Names: a capitalised word (or ALL CAPS), then up to three more, with bin/binti/van/de between.
  // A word followed by a colon is the next field label ("Alamat:"), not part of the name.
  const NAME_WORD = String.raw`(?![A-Za-z'’.-]+\s*:)(?:[A-Z]\.|[A-Z][A-Za-z'’-]*)`;   // initials may carry a dot, other words may not
  const NAME = String.raw`${NAME_WORD}(?:[ \t]+(?:(?:bin|binti|bte|van|de|al|von)[ \t]+)?${NAME_WORD}){0,3}`;
  const NAME_LABELS = ['nama lengkap', 'nama ibu kandung', 'nama pemegang', 'nama', 'full name', 'name', 'penggugat', 'tergugat', 'pemohon', 'termohon', 'saksi',
    'plaintiff', 'defendant', 'petitioner', 'respondent', 'applicant', 'witness'].map(w => w.split(' ').map(ci).join(String.raw`\s+`)).join('|');
  const TITLES = String.raw`(?:Mr|Mrs|Ms|Miss|Mx|Dr|Prof|Bapak|Ibu|Pak|Bu|Sdr|Sdri|Tn|Ny|Nn|Hj|Drs|Ir)`;

  // Indonesia
  const nikOk = d => d.length === 16 && !/^(\d)\1+$/.test(d) &&
    /^(?:1[1-9]|[2-9]\d)\d{4}(?:0[1-9]|[12]\d|3[01]|4[1-9]|[56]\d|7[01])(?:0[1-9]|1[0-2])\d{6}$/.test(d);   // province, area, day (+40 for women), month
  const STREET = ['Jalan', 'Jl', 'Jln', 'Gang', 'Gg'].flatMap(w => [w, w.toUpperCase()]).join('|');
  const UNITS = ['Kelurahan', 'Kel', 'Desa', 'Kecamatan', 'Kec', 'Kabupaten', 'Kab', 'Kota', 'Provinsi', 'Prov'].flatMap(w => [w, w.toUpperCase()]).join('|');
  // Street, then up to nine more words or numbers (house number, kelurahan, kecamatan, city). A new line only continues
  // the address after a comma. RT/RW and Kel./Kec./Kota are handled below, and a word followed by a colon is the next field label.
  const SEP = String.raw`(?:,\s*|[ \t]+)`;
  const ADDR_WORD = String.raw`(?!(?:RT|RW|${UNITS})\b)(?![A-Za-z]+\s*:)(?:[A-Z][\w.'-]*|\d+[A-Za-z]?)`;
  const ID_ADDRESS = new RegExp(String.raw`\b(?:${STREET})\.?[ \t]+${ADDR_WORD}(?:${SEP}${ADDR_WORD}){0,9}` +
    String.raw`(?:${SEP}RT\.?\s*\d{1,3}\s*[/,]?\s*RW\.?\s*\d{1,3})?` +
    String.raw`(?:${SEP}(?:${UNITS})\.?[ \t]+[A-Z][A-Za-z-]*(?:[ ][A-Z][A-Za-z-]*)?)*` +
    String.raw`(?:,?[ \t]*\d{5}(?!\d))?`, 'g');

  const CATEGORIES = [
    {
      id: 'email', short: 'Email', label: 'Email addresses', on: true,
      find: s => ranges(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, s),
    },
    {
      id: 'name', short: 'Names', label: 'Names', on: true,
      hint: 'Names after “Name:” or “Nama:”, or after Mr., Ms., Dr., Bapak, Ibu. Add other names as your own words.',
      find: s => uniq([
        ...group1(new RegExp(String.raw`\b(?:${NAME_LABELS})\s*[:\-–]\s*(${NAME})`, 'gd'), s),
        ...ranges(new RegExp(String.raw`\b${TITLES}\.?[ \t]+${NAME}`, 'g'), s),
      ]),
    },
    {
      id: 'dob', short: 'Birth date', label: 'Dates of birth', on: true,
      hint: 'Dates after DOB, Date of birth, Tanggal lahir or Tempat/Tgl lahir (the birthplace is included).',
      find: s => group1(new RegExp(
        String.raw`(?:\bDOB|\bD\.O\.B\.?|date of birth|\bborn(?: on)?|tempat\s*/?\s*(?:tgl|tanggal)\.?\s*lahir|tanggal\s+lahir|tgl\.?\s*lahir|\bTTL|\blahir)` +
        String.raw`\s*[:\-]?\s*(?:di\s+|in\s+)?((?:[A-Z][A-Za-z]+(?:[ ][A-Z][A-Za-z]+)?[ ]*,[ ]*)?(?:${DATE_SRC}))`, 'gdi'), s),
    },
    {
      id: 'card', short: 'Cards', label: 'Card numbers', on: false,
      find: s => ranges(/(?<![\d-])(?:\d[ -]?){12,18}\d(?![\d-])/g, s, m => {
        const d = m[0].replace(/\D/g, '');
        return d.length >= 13 && d.length <= 19 && luhn(d);
      }),
    },
    {
      id: 'ssn', short: 'SSN', label: 'Social Security numbers', on: false,
      find: s => ranges(/(?<!\d)(?!000|666|9\d\d)\d{3}[- ](?!00)\d{2}[- ](?!0000)\d{4}(?!\d)/g, s),
    },
    {
      id: 'iban', short: 'IBAN', label: 'Bank accounts (IBAN)', on: false,
      find: s => ranges(/\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,3})?\b/g, s,
        m => mod97(m[0].replace(/ /g, ''))),
    },
    {
      id: 'ein', short: 'EIN', label: 'Tax IDs (EIN)', on: false,
      find: s => ranges(/(?<!\d)\d{2}-\d{7}(?!\d)/g, s),
    },
    {
      id: 'npwp', short: 'NPWP', label: 'Tax IDs (NPWP, Indonesia)', on: false,
      hint: 'Written 12.345.678.9-012.345.',
      find: s => ranges(/(?<!\d)\d{2}\.\d{3}\.\d{3}\.\d-\d{3}\.\d{3}(?!\d)/g, s),
    },
    {
      id: 'nik', short: 'NIK / KK', label: 'National ID numbers (NIK, KK)', on: false,
      hint: 'Indonesian 16-digit ID and family card numbers, with or without spaces.',
      find: s => ranges(/(?<!\d)\d(?:[ .-]?\d){15}(?!\d)/g, s, m => nikOk(m[0].replace(/\D/g, ''))),
    },
    {
      id: 'id', short: 'Account / ID numbers', label: 'Labelled account and ID numbers', on: false,
      hint: 'Numbers that follow words like account, policy, passport, NIK, rekening, paspor.',
      find: s => group1(
        /\b(?:account|acct|a\/c|routing|policy|member|patient|claim|licen[sc]e|passport|MRN|TIN|ITIN|NIK|KTP|KK|NPWP|rekening|rek|paspor|SIM|BPJS|STNK|BPKB|NIP|NRP)\b\.?\s*(?:no\.?|nomor|nomer|number|num\.?|#|id)?\s*[:#]?\s*([A-Z0-9][A-Z0-9.-]{4,}[A-Z0-9])/gdi, s,
        m => /\d/.test(m[1])),
    },
    {
      id: 'address', short: 'Addresses', label: 'Street addresses', on: false,
      hint: 'US streets and PO boxes, and Indonesian addresses (Jl., Gg., RT/RW, Kel., Kec., Kota).',
      find: s => uniq([
        ...ranges(/\b\d{1,6}\s+(?:[NSEW]\.?\s+)?(?:[A-Z][a-zA-Z]+\s+){1,3}(?:Street|St|Avenue|Ave|Road|Rd|Boulevard|Blvd|Lane|Ln|Drive|Dr|Court|Ct|Way|Place|Pl|Parkway|Pkwy|Terrace|Circle|Cir)\b\.?(?:,?\s+(?:Apt|Apartment|Suite|Ste|Unit|Floor|Fl|#)\.?\s*[\w-]+)?(?:,\s*[A-Z][a-zA-Z .]+,\s*[A-Z]{2}\s+\d{5}(?:-\d{4})?)?/g, s),
        ...ranges(/\bP\.?O\.? Box \d+\b/gi, s),
        ...ranges(ID_ADDRESS, s),
      ]),
    },
    {
      id: 'ip', short: 'IP addresses', label: 'IP addresses', on: false,
      find: s => ranges(/\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g, s),
    },
    {
      id: 'phone', short: 'Phone', label: 'Phone numbers', on: false,
      hint: 'International, US, and Indonesian (+62, 08…, 021-…).',
      find: s => uniq([
        ...ranges(/(?<![\w.])(?:\+\d{1,3}[ .-]?)?(?:\(\d{2,4}\)[ .-]?|\d{2,4}[ .-])\d{3,4}[ .-]?\d{3,4}(?!\d)/g, s, m => {
          const n = m[0].replace(/\D/g, '').length;
          if (/^\d{1,3}(?:\.\d{3}){2,}$/.test(m[0])) return false;   // 1.500.000.000 is an amount, not a phone number
          return n >= 9 && n <= (m[0].startsWith('+') ? 13 : 11);
        }),
        // Indonesian mobile: +62 812-3456-7890, 0812 3456 7890, 08123456789
        ...ranges(/(?<![\w.])(?:\+62|62|0)[ .-]?8\d{1,2}[ .-]?\d{3,4}[ .-]?\d{2,5}(?!\d)/g, s, m => {
          const n = m[0].replace(/\D/g, '').length;
          return n >= 10 && n <= 14;
        }),
        // Indonesian landline: (021) 555 1234, 021-5551234
        ...ranges(/(?<![\w.])(?:\(0\d{1,3}\)|0\d{1,3})[ .-]?\d{3,4}[ .-]?\d{3,4}(?!\d)/g, s, m => {
          const n = m[0].replace(/\D/g, '').length;
          return n >= 9 && n <= 12;
        }),
      ]),
    },
    {
      id: 'date', short: 'All dates', label: 'All dates', on: false,
      hint: 'Every date, including filing and hearing dates.',
      find: s => ranges(new RegExp(DATE_SRC, 'gi'), s),
    },
  ];

  // Your own terms: names, case numbers, company names. Case-insensitive, any run of spaces matches.
  const esc = t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  function findTerms(str, terms) {
    const out = [];
    for (const t of terms) {
      const body = esc(t).replace(/\s+/g, String.raw`\s+`);
      const re = new RegExp((/^\w/.test(t) ? String.raw`\b` : '') + body + (/\w$/.test(t) ? String.raw`\b` : ''), 'gi');
      out.push(...ranges(re, str));
    }
    return out;
  }

  window.PII = { CATEGORIES, findTerms };
})();
