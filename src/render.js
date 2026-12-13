/**
 * render.js – Shared Handlebars compilation for every output (PDF, HTML,
 * single-language and the switchable multilang file). Centralising it here
 * guarantees all languages render through the exact same template + helpers,
 * so the format is identical across English, French, Spanish, German, Arabic.
 */

const Handlebars = require('handlebars');
const fs = require('fs');
const path = require('path');

const TEMPLATE_PATH = path.join(__dirname, '..', 'templates', 'resume.hbs');

// Section-heading labels fall back to English when a data file omits them.
const DEFAULT_LABELS = {
  summary: 'Professional Summary',
  experience: 'Professional Experience',
  education: 'Education',
  skills: 'Technical Skills',
  projects: 'Key Projects',
  certifications: 'Certifications',
  languages: 'Languages',
};

// {{t "summary"}} → meta.labels.summary, else English default, else the key.
Handlebars.registerHelper('t', function (key, options) {
  const root = (options && options.data && options.data.root) || {};
  const labels = (root.meta && root.meta.labels) || {};
  return labels[key] || DEFAULT_LABELS[key] || key;
});

let _template;
function getTemplate() {
  if (!_template) {
    _template = Handlebars.compile(fs.readFileSync(TEMPLATE_PATH, 'utf8'));
  }
  return _template;
}

/** Compile a resume data object into a full HTML document string. */
function renderHtml(data) {
  return getTemplate()(data);
}

module.exports = { renderHtml, DEFAULT_LABELS };
