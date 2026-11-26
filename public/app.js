const $ = (selector) => document.querySelector(selector);
const STORAGE_KEYS = { saved: 'ff_saved_v1', outreach: 'ff_outreach_v1', searches: 'ff_searches_v1' };

const state = {
  taxonomy: {}, countries: [],
  results: [], saved: readStore(STORAGE_KEYS.saved, []), outreach: readStore(STORAGE_KEYS.outreach, []),
  searches: readStore(STORAGE_KEYS.searches, []), activeCandidate: null, activeView: 'search',
  lastRawText: '', lastSearch: null, sessionSearches: 0
};

function readStore(key, fallback) {
  try {
    const value = JSON.parse(localStorage.getItem(key) || 'null');
    return Array.isArray(value) ? value : fallback;
  } catch { return fallback; }
}
function writeStore(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); }
  catch { showToast('Browser storage is full. Remove some saved records.'); }
}
function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}
function money(value) {
  return value == null || Number.isNaN(Number(value)) ? 'Price not returned' : `$${Number(value).toLocaleString(undefined, { maximumFractionDigits: 2 })}`;
}
function showToast(message) {
  const toast = $('#toast');
  toast.textContent = message;
  toast.classList.add('show');
  clearTimeout(showToast.timer);
  showToast.timer = setTimeout(() => toast.classList.remove('show'), 2800);
}
function updateCounts() {
  $('#saved-count').textContent = state.saved.length;
  $('#contacted-count').textContent = state.outreach.length;
  $('#stat-searches').textContent = state.sessionSearches;
  $('#stat-saved').textContent = state.saved.length;
  $('#stat-contacted').textContent = state.outreach.length;
}
function setConnection(status, message) {
  const dot = $('#sidebar-status-dot');
  dot.classList.remove('connected', 'error');
  if (status === 'connected') dot.classList.add('connected');
  if (status === 'error') dot.classList.add('error');
  $('#sidebar-status-title').textContent = status === 'connected' ? 'Fiverr MCP connected' : status === 'error' ? 'Connection issue' : 'Checking connection…';
  $('#sidebar-status-copy').textContent = message;
}

async function getJson(url, options = {}) {
  const response = await fetch(url, options);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
  return data;
}

async function loadTaxonomy() {
  const data = await getJson('/api/taxonomy');
  state.taxonomy = data.taxonomy || {};
  state.countries = data.countries || [];
  const categorySelect = $('#category');
  categorySelect.innerHTML = '<option value="">Choose a category</option>' + Object.keys(state.taxonomy).map(name => `<option value="${escapeHtml(name)}">${escapeHtml(name)}</option>`).join('');
  const countrySelect = $('#country');
  countrySelect.innerHTML = '<option value="All countries">All countries</option>' + state.countries.map(name => `<option value="${escapeHtml(name)}">${escapeHtml(name)}</option>`).join('');
  updateSubcategories();
}

function updateSubcategories() {
  const category = $('#category').value;
  const subSelect = $('#subcategory');
  const subcategories = state.taxonomy[category] || [];
  subSelect.innerHTML = subcategories.length
    ? '<option value="">Any subcategory</option>' + subcategories.map(name => `<option value="${escapeHtml(name)}">${escapeHtml(name)}</option>`).join('')
    : '<option value="">Choose a category first</option>';
  subSelect.disabled = !subcategories.length;
}

async function checkConnection() {
  setConnection('checking', 'Checking Fiverr’s official MCP server…');
  $('#check-connection').disabled = true;
  try {
    const data = await getJson('/api/mcp-status');
    setConnection('connected', `Available tools: ${(data.tools || []).slice(0, 3).join(', ')}${(data.tools || []).length > 3 ? '…' : ''}`);
    showToast('Fiverr MCP connection is ready.');
  } catch (error) {
    setConnection('error', error.message);
    showToast(`Could not connect: ${error.message}`);
  } finally {
    $('#check-connection').disabled = false;
  }
}

function getSearchPayload() {
  const project = $('#project-brief').value.trim();
  const category = $('#category').value;
  const subcategory = $('#subcategory').value;
  const keywords = $('#keywords').value.trim();
  const pieces = [];
  if (category) pieces.push(`Fiverr category: ${category}.`);
  if (subcategory) pieces.push(`Relevant service/subcategory: ${subcategory}.`);
  if (keywords) pieces.push(`Related skills and keywords: ${keywords}.`);
  pieces.push(project);
  return {
    category, subcategory, keywords,
    projectBrief: pieces.join('\n'),
    country: $('#country').value,
    sellerLevel: $('#seller-level').value,
    language: $('#language').value,
    deliveryTime: $('#delivery').value,
    minGigPrice: $('#min-price').value,
    maxGigPrice: $('#max-price').value
  };
}

function setSearching(isSearching) {
  const button = $('#search-button');
  button.disabled = isSearching;
  button.querySelector('span:nth-child(2)').textContent = isSearching ? 'Searching Fiverr…' : 'Search Fiverr freelancers';
  button.querySelector('.button-arrow').textContent = isSearching ? '···' : '→';
}

function showResultsMessage(title, message, error = false) {
  const box = $('#results-message');
  box.hidden = false;
  box.innerHTML = `<div class="empty-graphic ${error ? 'plane' : ''}"><span>${error ? '!' : '⌕'}</span></div><h3>${escapeHtml(title)}</h3><p>${escapeHtml(message)}</p>`;
}

async function runSearch(event) {
  event?.preventDefault();
  const payload = getSearchPayload();
  if (payload.projectBrief.trim().length < 8) {
    showToast('Add a project description before searching.');
    $('#project-brief').focus();
    return;
  }
  if (payload.minGigPrice && payload.maxGigPrice && Number(payload.minGigPrice) > Number(payload.maxGigPrice)) {
    showToast('Minimum Gig price cannot be greater than the maximum.');
    return;
  }
  state.lastSearch = payload;
  state.sessionSearches += 1;
  updateCounts();
  state.results = [];
  $('#results-list').innerHTML = '';
  $('#result-count').textContent = '…';
  $('#results-caption').textContent = 'Searching using Fiverr’s official read-only marketplace connector.';
  $('#raw-debug').hidden = true;
  showResultsMessage('Searching the Fiverr marketplace…', 'The official connector is finding up to five matching freelancers and checking their published Gigs.');
  setSearching(true);
  try {
    const data = await getJson('/api/search', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
    });
    state.results = (data.candidates || []).map(candidate => ({ ...candidate, searchBrief: payload.projectBrief }));
    state.lastRawText = data.rawText || '';
    const searchRecord = { at: new Date().toISOString(), brief: payload.projectBrief, country: payload.country, returned: data.totalReturned || 0, matched: state.results.length };
    state.searches.unshift(searchRecord);
    state.searches = state.searches.slice(0, 50);
    writeStore(STORAGE_KEYS.searches, state.searches);
    $('#result-count').textContent = state.results.length;
    const countryText = payload.country === 'All countries' ? 'all locations' : payload.country;
    $('#results-caption').textContent = `${data.totalReturned || 0} candidate(s) returned from Fiverr MCP · ${countryText}`;
    if (!state.results.length) {
      showResultsMessage('No matches passed your filters.', 'Try widening your project description or price range. The official connector returns up to five results per search.');
    } else {
      $('#results-message').hidden = true;
      renderCandidateList($('#results-list'), state.results, 'results');
    }
    if (data.filteredOut) showToast(`${data.filteredOut} candidate(s) were outside your listed Gig price range.`);
    if (data.unknownPriceCount) $('#results-caption').textContent += ` · ${data.unknownPriceCount} seller(s) had no readable Gig price and were kept for review.`;
    if (data.enrichmentNotes?.length) showToast('Some Gig details could not be loaded; see notes below.');
    if (data.rawText && !state.results.length) {
      $('#raw-debug').hidden = false;
      $('#raw-debug').textContent = `MCP raw result (for troubleshooting):\n${data.rawText}`;
    }
  } catch (error) {
    $('#result-count').textContent = '0';
    $('#results-caption').textContent = 'Fiverr MCP search did not complete.';
    showResultsMessage('Could not complete Fiverr search.', error.message, true);
    showToast(error.message);
    setConnection('error', error.message);
  } finally {
    setSearching(false);
  }
}

function isSaved(candidate) { return state.saved.some(item => item.id === candidate.id); }
function isContacted(candidate) { return state.outreach.some(item => item.id === candidate.id); }
function candidateCard(candidate, context = 'results') {
  const saved = isSaved(candidate);
  const contacted = isContacted(candidate);
  const initials = (candidate.name || 'F').split(/\s+/).slice(0, 2).map(part => part[0] || '').join('').toUpperCase();
  const services = (candidate.gigTitles || []).slice(0, 4);
  const profileUrl = candidate.profileUrl || '';
  const priceUnknown = candidate.minGigPrice == null;
  const resultContext = context === 'results';
  const location = candidate.location || 'Location not returned';
  const priceLine = priceUnknown ? '<span class="candidate-price unknown">Gig starting price not returned</span>' : `<span class="candidate-price">From ${money(candidate.minGigPrice)}${candidate.maxGigPrice != null && candidate.maxGigPrice !== candidate.minGigPrice ? ` · up to ${money(candidate.maxGigPrice)}` : ''}</span>`;
  const meta = [
    `<span>⌖ ${escapeHtml(location)}</span>`,
    candidate.rating != null ? `<span class="rating">★ ${escapeHtml(candidate.rating.toFixed(1))}</span>` : '',
    candidate.reviewCount != null ? `<span>◌ ${escapeHtml(candidate.reviewCount)} reviews</span>` : ''
  ].filter(Boolean).join('');
  return `<article class="candidate-card" data-candidate-id="${escapeHtml(candidate.id)}">
    <div class="candidate-main">
      <div class="candidate-avatar">${escapeHtml(initials || 'F')}</div>
      <div class="candidate-info">
        <div class="candidate-topline"><h3>${escapeHtml(candidate.name || 'Fiverr seller')}</h3><span class="candidate-location">${candidate.username ? `@${escapeHtml(candidate.username)}` : 'Fiverr seller'}</span></div>
        <div class="candidate-meta">${meta}</div>
        <p class="candidate-services">${services.length ? `Published services: ${services.map(escapeHtml).join(' · ')}` : 'Published Gig titles were not returned for this seller.'}</p>
        <div class="gig-chips">${priceLine}${candidate.username ? `<span class="gig-chip">Fiverr username verified by MCP</span>` : ''}</div>
      </div>
    </div>
    <div class="candidate-actions">
      ${profileUrl ? `<a class="small-action primary-small" href="${escapeHtml(profileUrl)}" target="_blank" rel="noopener noreferrer">Open profile ↗</a>` : '<button class="small-action" disabled>No profile link</button>'}
      <button class="small-action" data-action="draft" data-id="${escapeHtml(candidate.id)}">Draft inquiry</button>
      <button class="small-action ${saved ? 'saved' : ''}" data-action="save" data-id="${escapeHtml(candidate.id)}">${saved ? '★ Saved' : '☆ Save'}</button>
      ${resultContext ? `<button class="small-action" data-action="contact" data-id="${escapeHtml(candidate.id)}" ${contacted ? 'disabled' : ''}>${contacted ? '✓ Contacted' : 'Mark contacted'}</button>` : ''}
      ${!resultContext && context === 'saved' ? `<button class="small-action" data-action="remove-save" data-id="${escapeHtml(candidate.id)}">Remove</button>` : ''}
      ${context === 'outreach' ? `<button class="small-action" data-action="cycle-status" data-id="${escapeHtml(candidate.id)}">Status: ${escapeHtml(state.outreach.find(item => item.id === candidate.id)?.status || 'Contacted')}</button>` : ''}
    </div>
  </article>`;
}

function renderCandidateList(target, candidates, context) {
  if (!candidates.length) { target.innerHTML = ''; return; }
  let sorted = [...candidates];
  const sort = $('#sort-results')?.value || 'relevance';
  if (context === 'results') {
    if (sort === 'price-low') sorted.sort((a,b) => (a.minGigPrice ?? Infinity) - (b.minGigPrice ?? Infinity));
    if (sort === 'price-high') sorted.sort((a,b) => (b.minGigPrice ?? -Infinity) - (a.minGigPrice ?? -Infinity));
    if (sort === 'rating') sorted.sort((a,b) => (b.rating ?? -Infinity) - (a.rating ?? -Infinity));
  }
  target.innerHTML = sorted.map(candidate => candidateCard(candidate, context)).join('');
}

function candidateById(id) {
  return [...state.results, ...state.saved, ...state.outreach].find(item => item.id === id) || null;
}
function toggleSave(id) {
  const candidate = candidateById(id);
  if (!candidate) return;
  if (isSaved(candidate)) state.saved = state.saved.filter(item => item.id !== id);
  else state.saved.unshift({ ...candidate, savedAt: new Date().toISOString() });
  writeStore(STORAGE_KEYS.saved, state.saved);
  updateCounts();
  renderCandidateList($('#results-list'), state.results, 'results');
  renderSaved();
  showToast(isSaved(candidate) ? 'Freelancer saved to your shortlist.' : 'Freelancer removed from your shortlist.');
}
function markContacted(id) {
  const candidate = candidateById(id);
  if (!candidate || isContacted(candidate)) return;
  state.outreach.unshift({ ...candidate, contactedAt: new Date().toISOString(), status: 'Contacted' });
  writeStore(STORAGE_KEYS.outreach, state.outreach);
  updateCounts();
  renderCandidateList($('#results-list'), state.results, 'results');
  renderOutreach();
  showToast('Marked as contacted. This only updates your local tracker.');
}
function removeSaved(id) {
  state.saved = state.saved.filter(item => item.id !== id);
  writeStore(STORAGE_KEYS.saved, state.saved);
  updateCounts();
  renderSaved();
  renderCandidateList($('#results-list'), state.results, 'results');
}
function cycleStatus(id) {
  const statuses = ['Contacted', 'Replied', 'In discussion', 'Not proceeding'];
  const item = state.outreach.find(entry => entry.id === id);
  if (!item) return;
  const index = statuses.indexOf(item.status);
  item.status = statuses[(index + 1) % statuses.length];
  item.updatedAt = new Date().toISOString();
  writeStore(STORAGE_KEYS.outreach, state.outreach);
  renderOutreach();
  showToast(`Status updated: ${item.status}`);
}

function renderSaved() {
  renderCandidateList($('#saved-list'), state.saved, 'saved');
  $('#saved-empty').hidden = state.saved.length > 0;
}
function renderOutreach() {
  renderCandidateList($('#outreach-list'), state.outreach, 'outreach');
  $('#outreach-empty').hidden = state.outreach.length > 0;
  const replied = state.outreach.filter(item => ['Replied', 'In discussion'].includes(item.status)).length;
  $('#tracker-summary').innerHTML = `<div class="tracker-tile"><strong>${state.outreach.length}</strong><span>Marked contacted</span></div><div class="tracker-tile"><strong>${replied}</strong><span>Replies / discussions</span></div><div class="tracker-tile"><strong>${state.outreach.filter(item => item.status === 'Not proceeding').length}</strong><span>Not proceeding</span></div>`;
}

function openDraft(id) {
  const candidate = candidateById(id);
  if (!candidate) return;
  state.activeCandidate = candidate;
  $('#draft-subtitle').textContent = `Inquiry for ${candidate.name}${candidate.username ? ` (@${candidate.username})` : ''}. Review and edit before sending on Fiverr.`;
  $('#draft-text').value = '';
  $('#draft-provider').textContent = 'Generate a personalized draft.';
  $('#open-profile-from-draft').href = candidate.profileUrl || 'https://www.fiverr.com/';
  $('#draft-modal').hidden = false;
  $('#draft-instructions').focus();
}
async function generateDraft() {
  const candidate = state.activeCandidate;
  if (!candidate) return;
  const button = $('#generate-draft');
  button.disabled = true;
  button.textContent = 'Generating…';
  try {
    const projectBrief = state.lastSearch?.projectBrief || candidate.searchBrief || 'I am exploring a project related to your published services.';
    const data = await getJson('/api/draft', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ candidate, projectBrief, customInstruction: $('#draft-instructions').value.trim() })
    });
    $('#draft-text').value = data.draft || '';
    $('#draft-provider').textContent = data.provider || 'Generated draft';
  } catch (error) { showToast(error.message); }
  finally { button.disabled = false; button.textContent = '✦ Generate draft'; }
}
async function copyDraft() {
  const text = $('#draft-text').value;
  if (!text.trim()) return showToast('Generate or write a message first.');
  try { await navigator.clipboard.writeText(text); showToast('Message copied to clipboard.'); }
  catch { $('#draft-text').select(); document.execCommand('copy'); showToast('Message copied.'); }
}

function switchView(view) {
  state.activeView = view;
  document.querySelectorAll('.view').forEach(node => node.classList.remove('active'));
  const target = $(`#view-${view}`);
  if (target) target.classList.add('active');
  document.querySelectorAll('.nav-item').forEach(node => node.classList.toggle('active', node.dataset.view === view));
  const labels = { search: 'Find freelancers', saved: 'Saved shortlist', outreach: 'Outreach tracker' };
  $('#breadcrumb-current').textContent = labels[view] || 'Workspace';
  if (view === 'saved') renderSaved();
  if (view === 'outreach') renderOutreach();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function bindEvents() {
  $('#category').addEventListener('change', updateSubcategories);
  $('#search-form').addEventListener('submit', runSearch);
  $('#check-connection').addEventListener('click', checkConnection);
  $('#use-example').addEventListener('click', () => {
    $('#category').value = 'Programming & Tech'; updateSubcategories();
    $('#subcategory').value = 'Automations & Agents';
    $('#keywords').value = 'Python, browser automation, API integrations, web scraping';
    $('#project-brief').value = 'I need a developer who can build a custom automation workflow that connects a browser-based process with external APIs and stores structured results. Experience with Python, browser automation, and reliable error handling would be useful. I am open to working with someone whose current Gigs cover related automation or scraping services.';
    $('#project-brief').focus();
    showToast('Example brief added. Adjust it before searching.');
  });
  document.querySelectorAll('.nav-item').forEach(button => button.addEventListener('click', () => switchView(button.dataset.view)));
  document.querySelectorAll('[data-view-target]').forEach(button => button.addEventListener('click', () => switchView(button.dataset.viewTarget)));
  $('#results-list').addEventListener('click', handleCardAction);
  $('#saved-list').addEventListener('click', handleCardAction);
  $('#outreach-list').addEventListener('click', handleCardAction);
  $('#sort-results').addEventListener('change', () => renderCandidateList($('#results-list'), state.results, 'results'));
  $('#close-modal').addEventListener('click', () => { $('#draft-modal').hidden = true; });
  $('#draft-modal').addEventListener('click', event => { if (event.target === $('#draft-modal')) $('#draft-modal').hidden = true; });
  $('#generate-draft').addEventListener('click', generateDraft);
  $('#copy-draft').addEventListener('click', copyDraft);
  document.addEventListener('keydown', event => { if (event.key === 'Escape') $('#draft-modal').hidden = true; });
}
function handleCardAction(event) {
  const button = event.target.closest('[data-action]');
  if (!button) return;
  const id = button.dataset.id;
  const action = button.dataset.action;
  if (action === 'save') toggleSave(id);
  if (action === 'draft') openDraft(id);
  if (action === 'contact') markContacted(id);
  if (action === 'remove-save') removeSaved(id);
  if (action === 'cycle-status') cycleStatus(id);
}

async function init() {
  bindEvents();
  updateCounts();
  renderSaved();
  renderOutreach();
  try { await loadTaxonomy(); }
  catch (error) { showToast(`Could not load category data: ${error.message}`); }
  // Do not block use of the local dashboard if the remote connector is temporarily down.
  checkConnection();
}

init();
