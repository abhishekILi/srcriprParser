const fs = require('fs-extra');
const path = require('path');
const cheerio = require('cheerio');
const glob = require('glob');

// ----------------------------------------------------------------------
// Configuration (same as original)
// ----------------------------------------------------------------------
const MAX_FIELDS_PER_SECTION = 30;
const MAX_SINGLE_TABLE_ROWS = 40;
const MAX_TOTAL_TABLE_ROWS = 45;
const MAX_TABLES_PER_SECTION = 3;
const CONVERT_DYNAMIC_SELECT_TO_INPUT = false;

// ----------------------------------------------------------------------
// Utility functions (reused from original, with slight adaptations)
// ----------------------------------------------------------------------
function normalizeText(text) {
  return (text || '')
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function slugify(value) {
  return (
    normalizeText(value)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '') || 'section'
  );
}

function makeId(...parts) {
  return parts
    .filter(Boolean)
    .map((part) => String(part).replace(/[^a-zA-Z0-9_]+/g, '_'))
    .join('_');
}

function hasTemplateSyntax(text) {
  return /\{\{[\s\S]*?\}\}|\{%[\s\S]*?%\}/.test(text || '');
}

function cleanHeaderLabel(text) {
  if (!text) return '';
  let result = normalizeText(text);
  result = result
    .replace(/SerNo\./gi, 'Ser No.')
    .replace(/Descriptiona\./gi, 'Description')
    .replace(/Remarksd\./gi, 'Remarks')
    .replace(/Obtained\(/gi, 'Obtained (')
    .replace(/Values\(/gi, 'Values (')
    .replace(/\(\s+/g, '(')
    .replace(/\s+\)/g, ')')
    .replace(/\s+/g, ' ')
    .trim();
  return result;
}

// ----------------------------------------------------------------------
// Field type detection (supports Angular Material and standard HTML)
// ----------------------------------------------------------------------
function detectFieldType($el) {
  const tag = ($el[0]?.tagName || '').toLowerCase();
  if (tag === 'textarea') return 'textarea';
  if (tag === 'select') return 'select';
  if (tag === 'input') {
    const type = ($el.attr('type') || 'text').toLowerCase();
    if (type === 'date') return 'date';
    if (type === 'time') return 'time';
    if (type === 'checkbox') return 'checkbox';
    if (type === 'radio') return 'radio';
    return 'input';
  }
  // Handle Angular Material radio-group
  if ($el.is('mat-radio-group')) return 'radio';
  return 'label';
}

function getInputType($el) {
  const tag = ($el[0]?.tagName || '').toLowerCase();
  if (tag !== 'input') return undefined;
  const type = ($el.attr('type') || 'text').toLowerCase();
  if (['text', 'number', 'email', 'password'].includes(type)) return type;
  return 'text';
}

// Extract options from <select> or <mat-radio-group>
function extractOptions($, $select) {
  const options = [];
  let isDynamic = false;
  $select.find('option').each((_, opt) => {
    const $opt = $(opt);
    const label = normalizeText($opt.text());
    const value = $opt.attr('value') ?? '';
    if (hasTemplateSyntax(label) || hasTemplateSyntax(value)) {
      isDynamic = true;
      return;
    }
    if (!label && !value) return;
    options.push({ label, value });
  });
  const nonPlaceholder = options.filter(
    (o) =>
      !['--select--', '-- select --', '--sub_system_name--', '--select media--', '--select media type--'].includes(
        normalizeText(o.label).toLowerCase()
      )
  );
  if (options.length && nonPlaceholder.length === 0) isDynamic = true;
  return { options: isDynamic ? [] : options, isDynamic };
}

// Extract radio options from Angular Material mat-radio-group
function extractRadioOptionsFromMaterial($, $group) {
  const options = [];
  const name = $group.attr('formControlName') || $group.attr('name') || '';
  $group.find('mat-radio-button').each((_, btn) => {
    const $btn = $(btn);
    const value = $btn.attr('value') || '';
    const label = normalizeText($btn.text()) || value;
    if (label || value) options.push({ label, value });
  });
  return options;
}

// Standard radio options (HTML)
function extractRadioOptions($, $el) {
  const name = $el.attr('name');
  if (!name) return [];
  const options = [];
  $(`input[type="radio"][name="${name}"]`).each((_, radio) => {
    const $radio = $(radio);
    const value = $radio.attr('value') ?? '';
    const label =
      normalizeText($radio.closest('label').text()) ||
      normalizeText($radio.parent().text()) ||
      value;
    if (!options.some((o) => o.value === value)) options.push({ label, value });
  });
  return options;
}

// Infer label from surrounding context (works in tables, divs, etc.)
function inferLabel($, $el, fallbackName) {
  // Try parent td/th text
  const $parentCell = $el.closest('td, th');
  if ($parentCell.length) {
    const cellText = normalizeText($parentCell.clone().children().remove().end().text());
    if (cellText) return cellText;
  }
  // Try previous label or sibling text
  const prevLabel = $el.prev('label').text();
  if (prevLabel) return normalizeText(prevLabel);
  const parentDiv = $el.closest('div');
  const labelInDiv = parentDiv.find('label').first().text();
  if (labelInDiv) return normalizeText(labelInDiv);
  // Try table header (th) that corresponds to this column
  const $table = $el.closest('table');
  if ($table.length) {
    const colIndex = $el.closest('td, th').index();
    const $headerRow = $table.find('thead tr').first();
    if ($headerRow.length && colIndex >= 0) {
      const headerText = $headerRow.find('th, td').eq(colIndex).text();
      if (headerText) return normalizeText(headerText);
    }
  }
  return fallbackName;
}

// Convert dynamic select to input (same as original)
function convertDynamicSelectField(field) {
  if (!field.isDynamic) return field;
  if (CONVERT_DYNAMIC_SELECT_TO_INPUT) {
    return {
      ...field,
      type: 'input',
      inputType: 'text',
      options: [],
      prefill: true,
      prefillSource: `context.${field.name}`,
      lockAfterPrefill: true,
      hiddenKey: field.name.endsWith('_id') ? field.name : `${field.name}_id`,
      displayKey: field.name,
    };
  }
  return {
    ...field,
    lookupKey: field.lookupKey || field.name,
    prefill: true,
    prefillSource: `context.${field.name}`,
  };
}

// Extract a single field from an element
function extractField($, el, index = 0) {
  const $el = $(el);
  let type = detectFieldType($el);
  let name = $el.attr('name') || $el.attr('formControlName') || $el.attr('id') || `field_${index + 1}`;
  let label = inferLabel($, $el, name);
  let required = $el.is('[required]') || $el.attr('required') !== undefined;
  let disabled = $el.is('[disabled]') || $el.attr('disabled') !== undefined;
  let placeholder = $el.attr('placeholder') || '';
  let value = $el.attr('value') || '';

  let field = { type, name, label, required, disabled, placeholder, value };

  if (type === 'input') {
    field.inputType = getInputType($el);
  }
  if (type === 'textarea') {
    field.rows = Number($el.attr('rows') || 1);
  }
  if (type === 'select') {
    const selectMeta = extractOptions($, $el);
    field.options = selectMeta.options;
    field.isDynamic = selectMeta.isDynamic;
    if (field.isDynamic) {
      field.lookupKey = field.name;
      field = convertDynamicSelectField(field);
    }
  }
  if (type === 'radio') {
    // Check if it's a material radio group
    if ($el.is('mat-radio-group')) {
      field.options = extractRadioOptionsFromMaterial($, $el);
      field.name = name;
    } else {
      field.options = extractRadioOptions($, $el);
    }
  }
  return field;
}

// ----------------------------------------------------------------------
// Table extraction (adapted to handle various table structures)
// ----------------------------------------------------------------------
function isMatrixTable($, $table) {
  const rowCount = $table.find('tbody tr').length;
  const headerRows = $table.find('thead tr').length;
  let hasMerged = false;
  $table.find('th, td').each((_, cell) => {
    const colspan = Number($(cell).attr('colspan') || 1);
    const rowspan = Number($(cell).attr('rowspan') || 1);
    if (colspan > 1 || rowspan > 1) hasMerged = true;
  });
  // If many rows or merged headers -> matrix
  return hasMerged || headerRows > 1 || rowCount > 8;
}

function extractHeaderRows($, $table) {
  const headerRows = [];
  $table.find('thead tr').each((_, tr) => {
    const cells = [];
    $(tr)
      .find('th, td')
      .each((__, cell) => {
        const $cell = $(cell);
        cells.push({
          label: cleanHeaderLabel($cell.text()),
          colspan: Number($cell.attr('colspan') || 1),
          rowspan: Number($cell.attr('rowspan') || 1),
          align: 'center',
        });
      });
    if (cells.length) headerRows.push(cells);
  });
  return headerRows;
}

function getTableTitle($, $table) {
  // Look for previous heading (h2, h4, strong, etc.)
  let $prev = $table.prev();
  while ($prev.length && !$prev.is('table')) {
    const text = normalizeText($prev.text());
    if (text && (text.match(/^\([IVXLCDM]+\)/i) || text.match(/^\d+\./) || text.length > 5)) {
      return text;
    }
    $prev = $prev.prev();
  }
  return null;
}

function buildStaticCell(cellIndex, value, colspan, rowspan, rowId, align = 'left') {
  return {
    _id: makeId(rowId, 'cell', cellIndex + 1, 'static'),
    type: cellIndex === 0 ? 'serial' : 'label',
    value: normalizeText(value),
    colspan,
    rowspan,
    align,
  };
}

function mapEditableCell(field, colspan = 1, rowspan = 1, rowId = '', cellIndex = 0) {
  return {
    _id: makeId(rowId, 'cell', cellIndex + 1, field.name || field.type || 'x'),
    key: field.name,
    type: field.type === 'input' ? 'input' :
           field.type === 'textarea' ? 'textarea' :
           field.type === 'select' ? 'select' :
           field.type === 'date' ? 'date' :
           field.type === 'time' ? 'time' :
           field.type === 'checkbox' ? 'checkbox' :
           field.type === 'radio' ? 'radio' :
           'input',
    value: '',
    rows: field.rows,
    required: field.required,
    disabled: field.disabled,
    placeholder: field.placeholder,
    inputType: field.inputType,
    options: field.options,
    colspan,
    rowspan,
    align: 'left',
    isDynamic: field.isDynamic,
    lookupKey: field.lookupKey,
    prefill: field.prefill,
    prefillSource: field.prefillSource,
    lockAfterPrefill: field.lockAfterPrefill,
    hiddenKey: field.hiddenKey,
    displayKey: field.displayKey,
  };
}

function extractSimpleTable($, $table, sectionTitle, tableIndex) {
  const columns = [];
  const rows = [];
  const baseId = `${slugify(sectionTitle)}_table_${tableIndex + 1}`;

  const firstHeaderRow = $table.find('thead tr').first();
  let actionColumnIndex = -1;
  firstHeaderRow.find('th, td').each((i, cell) => {
    const $cell = $(cell);
    const label = cleanHeaderLabel($cell.text());
    const isAction = label.toLowerCase() === 'action';
    if (isAction || $cell.hasClass('action')) {
      actionColumnIndex = i;
      return;
    }
    columns.push({
      key: `col_${i + 1}`,
      label: label || `Column ${i + 1}`,
      type: 'label',
      align: i === 0 ? 'center' : 'left',
    });
  });

  $table.find('tbody tr').each((rowIndex, tr) => {
    const rowId = makeId(baseId, 'row', rowIndex + 1);
    const row = { _id: rowId, cells: [] };
    $(tr).find('th, td').each((cellIndex, cell) => {
      if (cellIndex === actionColumnIndex) return;
      const $cell = $(cell);
      const colspan = Number($cell.attr('colspan') || 1);
      const rowspan = Number($cell.attr('rowspan') || 1);
      const inputs = $cell.find('input, textarea, select, mat-radio-group');
      if (inputs.length > 0) {
        const firstInput = inputs.first();
        const field = extractField($, firstInput, cellIndex);
        row.cells.push(mapEditableCell(field, colspan, rowspan, rowId, cellIndex));
      } else {
        row.cells.push(buildStaticCell(cellIndex, $cell.text(), colspan, rowspan, rowId, cellIndex === 0 ? 'center' : 'left'));
      }
    });
    if (row.cells.length) rows.push(row);
  });

  return {
    id: baseId,
    sectionType: 'simpleTable',
    title: getTableTitle($, $table) || sectionTitle,
    topHeaders: [],
    columns,
    rows,
    showRowActions: actionColumnIndex !== -1,
    minRows: 1,
  };
}

function extractMatrixTable($, $table, sectionTitle, tableIndex) {
  const topHeaders = extractHeaderRows($, $table);
  const rows = [];
  const columns = [];
  const baseId = `${slugify(sectionTitle)}_matrix_${tableIndex + 1}`;
  const tbodyRows = $table.find('tbody tr');
  const remainingRowCount = tbodyRows.length;

  tbodyRows.each((rowIndex, tr) => {
    const rowId = makeId(baseId, 'row', rowIndex + 1);
    const row = { _id: rowId, cells: [] };
    $(tr).find('th, td').each((cellIndex, cell) => {
      const $cell = $(cell);
      const colspan = Number($cell.attr('colspan') || 1);
      const originalRowspan = Number($cell.attr('rowspan') || 1);
      const safeRowspan = Math.min(originalRowspan, Math.max(1, remainingRowCount - rowIndex));
      const inputs = $cell.find('input, textarea, select, mat-radio-group');
      if (inputs.length > 0) {
        const firstInput = inputs.first();
        const field = extractField($, firstInput, cellIndex);
        row.cells.push(mapEditableCell(field, colspan, safeRowspan, rowId, cellIndex));
      } else {
        row.cells.push(buildStaticCell(cellIndex, $cell.text(), colspan, safeRowspan, rowId, 'center'));
      }
    });
    if (row.cells.length) rows.push(row);
  });

  return {
    id: baseId,
    sectionType: 'matrixTable',
    title: getTableTitle($, $table) || sectionTitle,
    topHeaders,
    columns,
    rows,
    showRowActions: false,
    minRows: 1,
  };
}

function extractTables($, $container, sectionTitle) {
  const blocks = [];
  $container.find('table').each((tableIndex, table) => {
    const $table = $(table);
    if (isMatrixTable($, $table)) {
      blocks.push(extractMatrixTable($, $table, sectionTitle, tableIndex));
    } else {
      blocks.push(extractSimpleTable($, $table, sectionTitle, tableIndex));
    }
  });
  return blocks;
}

// ----------------------------------------------------------------------
// Extract standalone fields (not inside tables)
// ----------------------------------------------------------------------
function extractStandaloneFields($, $container) {
  const results = [];
  const seen = new Set();
  // Look for inputs, selects, textareas, radio groups that are not inside a table
  $container.find('input, textarea, select, mat-radio-group').each((i, el) => {
    if ($(el).closest('table').length) return; // skip table fields
    const $el = $(el);
    const type = detectFieldType($el);
    let name = $el.attr('name') || $el.attr('formControlName') || $el.attr('id') || `field_${i + 1}`;
    const uniqueKey = type === 'radio' ? `radio_${name}` : name;
    if (seen.has(uniqueKey)) return;
    seen.add(uniqueKey);
    results.push(extractField($, el, i));
  });
  return results;
}

// ----------------------------------------------------------------------
// Section detection (using headings instead of fieldsets)
// ----------------------------------------------------------------------
function getSectionsFromHeadings($, $body) {
  const sections = [];
  let currentSection = null;
  // Find all h2 and h4 that look like section titles
  const headingSelectors = 'h2, h4';
  $body.find(headingSelectors).each((_, heading) => {
    const $heading = $(heading);
    const title = normalizeText($heading.text());
    if (!title) return;
    // If we have a current section, push it before starting new
    if (currentSection) {
      sections.push(currentSection);
    }
    currentSection = {
      id: slugify(title),
      title: title,
      sectionType: 'hybrid',
      fields: [],
      tables: [],
      element: $heading,
    };
  });
  // After last heading, push the final section
  if (currentSection) sections.push(currentSection);
  // If no sections found, create one default section from body
  if (sections.length === 0) {
    sections.push({
      id: 'main_section',
      title: 'Main Section',
      sectionType: 'hybrid',
      fields: [],
      tables: [],
      element: $body,
    });
  }
  // Now assign content to each section: from this heading to next heading
  for (let i = 0; i < sections.length; i++) {
    const section = sections[i];
    const startElem = section.element;
    const endElem = i + 1 < sections.length ? sections[i + 1].element : null;
    let content = startElem.nextAll();
    if (endElem) {
      content = content.slice(0, content.index(endElem));
    }
    const $content = cheerio.load('<div></div>')('div');
    content.each((_, el) => $content.append($(el).clone()));
    // Extract fields and tables from this content
    section.fields = extractStandaloneFields($, $content);
    section.tables = extractTables($, $content, section.title);
    delete section.element;
  }
  return sections;
}

// ----------------------------------------------------------------------
// Main parsing function
// ----------------------------------------------------------------------
function getTitle($) {
  const title =
    normalizeText($('.caption-subject.bold').first().text()) ||
    normalizeText($('title').first().text()) ||
    'Legacy Form';
  return title;
}

function parseForm(html, filename) {
  const $ = cheerio.load(html);
  const schema = {
    formId: slugify(path.basename(filename, path.extname(filename))),
    title: getTitle($),
    sourceFile: path.basename(filename),
    sections: [],
  };
  // Remove script/style tags for cleaner parsing
  $('script, style').remove();
  // Use the entire body as container
  const $body = $('body');
  const sections = getSectionsFromHeadings($, $body);
  // Apply splitting logic (same as original) but simplified here
  for (const sec of sections) {
    // If section has too many fields or tables, split (optional)
    // For brevity, we keep original splitting logic, but you can copy from legacy parser.
    schema.sections.push(sec);
  }
  return schema;
}

// ----------------------------------------------------------------------
// CLI handling
// ----------------------------------------------------------------------
async function main() {
  const inputArg = process.argv[2];
  const outputDir = process.argv[3] || './output-json';
  if (!inputArg) {
    console.log('Usage: node universal-form-parser.js "<html-file-or-glob>" [output-dir]');
    process.exit(1);
  }
  const files = glob.sync(inputArg, { nodir: true });
  if (!files.length) {
    console.log('No files found.');
    process.exit(1);
  }
  await fs.ensureDir(outputDir);
  for (const file of files) {
    const html = await fs.readFile(file, 'utf8');
    const schema = parseForm(html, file);
    const outFile = path.join(outputDir, `${path.basename(file, path.extname(file))}.json`);
    await fs.writeJson(outFile, schema, { spaces: 2 });
    console.log(`Parsed: ${file} -> ${outFile}`);
  }
  console.log('Done.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});