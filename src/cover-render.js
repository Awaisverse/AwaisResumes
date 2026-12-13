/**
 * cover-render.js – Compile templates/cover-letter.hbs into an HTML document.
 *
 * Kept separate from render.js (which owns the resume template) but uses the
 * same Handlebars approach, and the template reuses the resume's design tokens
 * so the cover letter's letterhead matches the resume exactly.
 */

const Handlebars = require('handlebars');
const fs = require('fs');
const path = require('path');

const TEMPLATE_PATH = path.join(__dirname, '..', 'templates', 'cover-letter.hbs');

let _template;
function getTemplate() {
  if (!_template) {
    _template = Handlebars.compile(fs.readFileSync(TEMPLATE_PATH, 'utf8'));
  }
  return _template;
}

/** Compile a { meta, personal, letter } object into a full HTML document string. */
function renderLetterHtml(data) {
  return getTemplate()(data);
}

module.exports = { renderLetterHtml };
