const API = 'https://docs.googleapis.com/v1/documents/';
const LIST_MARKER = /^\s*(?:[-*+•]|\d+[.)])\s+/;
const HEADING_MARKER = /^\s*#{1,6}\s+/;
const QUOTA_WAIT_MS = 5000;
const UNFINISHED_LIFETIME_S = 21600;

/**
 * Suggests the word-level changes that turn the selected text into the pasted text.
 * Stops at the deadline and saves the remaining changes for continueChanges.
 * @returns {{sent: number, total: number, busy: boolean}} How many changes were suggested.
 */
function suggestChanges(pasted, deadline) {
  const doc = DocumentApp.getActiveDocument();
  const documentId = doc.getId();
  const selected = readSelection(doc);
  if (!pasted.trim()) throw new Error('Paste the revised text first.');
  const name = `paste-diff-${Utilities.getUuid()}`;

  // A named range translates the selection into the positions used by the Docs API.
  // It is saved so that the API can see it, and it is always removed afterward.
  const tab = doc.getActiveTab().asDocumentTab();
  tab.addNamedRange(name, selected.addTo(tab.newRange()).build());
  doc.saveAndClose();
  const removeRange = writeControl => callDocsApi(`${documentId}:batchUpdate`,
    { requests: [{ deleteNamedRange: { name } }], writeControl }, deadline);
  let unsent;
  try {
    const snapshot = callDocsApi(
      `${documentId}?includeTabsContent=true&suggestionsViewMode=SUGGESTIONS_INLINE`, null, deadline);
    const passage = locatePassage(snapshot, name);
    if (normalizeBreaks(passage.text) !== normalizeBreaks(selected.text)) {
      throw new Error('The selection could not be matched to the document, so nothing was changed.');
    }
    const changes = findChanges(passage, fitToPassage(passage, pasted));
    if (changes.length === 0) throw new Error('The two texts are identical.');
    const { writeControl } = removeRange({ requiredRevisionId: snapshot.revisionId });
    unsent = {
      documentId,
      tabId: passage.tabId,
      changes,
      total: changes.length,
      revisionId: writeControl.requiredRevisionId,
    };
  } catch (error) {
    removeRange();
    throw error;
  }
  return sendChanges(unsent, deadline);
}

/** Sends the changes that were left when an earlier press reached its deadline. */
function continueChanges(deadline) {
  const saved = CacheService.getUserCache().get(
    unfinishedKey(DocumentApp.getActiveDocument().getId()));
  if (!saved) {
    throw new Error('The remaining changes are no longer available. Accept or reject the suggestions so far, then select the passage and suggest again.');
  }
  return sendChanges(JSON.parse(saved), deadline);
}

const unfinishedKey = documentId => `unfinished-${documentId}`;

/** Reads the selected paragraphs, any of which may be selected only in part. */
function readSelection(doc) {
  const selection = doc.getSelection();
  const pieces = !selection ? [] : selection.getRangeElements().map(range => {
    const element = range.getElement();
    if (!element.editAsText) throw new Error('Select only text, without images or other objects.');
    const text = element.editAsText().getText();
    if (!range.isPartial()) return { text, args: [element] };
    const [first, last] = [range.getStartOffset(), range.getEndOffsetInclusive()];
    return { text: text.slice(first, last + 1), args: [element.asText(), first, last] };
  }).filter(piece => piece.text !== '');
  const text = pieces.map(piece => piece.text).join('\n');
  if (!text.trim()) throw new Error('Select the text to replace first.');
  return {
    text,
    addTo: builder => pieces.reduce((range, { args }) => range.addElement(...args), builder),
  };
}

/**
 * Splits pasted text into paragraphs. When it has blank lines, they separate the
 * paragraphs. Otherwise each line break is either a paragraph break or a wrapped line,
 * whichever gives the number of paragraphs closer to the number selected.
 */
function splitParagraphs(pasted, selectedCount) {
  const lines = pasted.replace(/\r\n?/g, '\n').trim().split('\n').map(line => line.trim());
  const joined = [];
  lines.forEach((line, i) => {
    const continues = i > 0 && line && lines[i - 1]
      && !LIST_MARKER.test(line) && !HEADING_MARKER.test(line) && !HEADING_MARKER.test(lines[i - 1]);
    if (continues) joined[joined.length - 1] += ` ${line}`;
    else if (line) joined.push(line);
  });
  const distance = paragraphs => Math.abs(paragraphs.length - selectedCount);
  return !lines.includes('') && distance(lines) < distance(joined) ? lines : joined;
}

/** Adapts the pasted text to the layout of the passage it replaces. */
function fitToPassage({ text, hasList }, pasted) {
  const selected = text.split('\n').filter(line => line.trim());
  const keepsHeadings = selected.some(line => HEADING_MARKER.test(line));
  const paragraphs = splitParagraphs(pasted, selected.length).map(line => {
    const plain = keepsHeadings ? line : line.replace(HEADING_MARKER, '');
    return hasList ? plain.replace(LIST_MARKER, '') : plain;
  });
  const blankLines = (text.trim().match(/\n\s*\n/g) || []).length;
  const separator = blankLines > 0 && blankLines * 2 >= selected.length - 1 ? '\n\n' : '\n';
  return text.match(/^\s*/)[0] + paragraphs.join(separator) + text.match(/\s*$/)[0];
}

// Apps Script and the Docs API differ in how they report line breaks and empty paragraphs.
const normalizeBreaks = text => text.replace(/[\r\n\v]+/g, '\n').replace(/^\n|\n$/g, '');

const flattenTabs = tabs => tabs.reduce(
  (all, tab) => all.concat(tab, flattenTabs(tab.childTabs || [])), []);

/** Finds the text and API positions of the passage covered by a named range. */
function locatePassage(snapshot, name) {
  const tab = flattenTabs(snapshot.tabs).find(
    t => t.documentTab && (t.documentTab.namedRanges || {})[name]);
  if (!tab) throw new Error('The selection could not be found in the document. Nothing was changed.');
  const ranges = tab.documentTab.namedRanges[name].namedRanges[0].ranges;
  const start = Math.min(...ranges.map(range => range.startIndex));
  const rangeEnd = Math.max(...ranges.map(range => range.endIndex));
  const blocks = ranges.some(range => range.segmentId) ? [] : tab.documentTab.body.content.filter(
    block => (block.startIndex || 0) < rangeEnd && block.endIndex > start);
  if (blocks.length === 0 || blocks.some(block => !block.paragraph)) {
    throw new Error('Only text in the main body works, outside tables, headers and footnotes.');
  }

  // The newline that ends the last paragraph stays in place.
  const end = Math.min(rangeEnd, blocks[blocks.length - 1].endIndex - 1);
  const text = blocks.map(block => block.paragraph.elements
    .filter(e => e.startIndex < end && e.endIndex > start)
    .map(e => {
      if (!e.textRun) throw new Error('This passage contains an image, footnote or other object. Select only text.');
      if (e.textRun.suggestedInsertionIds || e.textRun.suggestedDeletionIds) {
        throw new Error('Accept or reject the existing suggestions in this passage first.');
      }
      return e.textRun.content.slice(Math.max(0, start - e.startIndex), end - e.startIndex);
    })
    .join('')).join('');
  return {
    text,
    start,
    tabId: tab.tabProperties.tabId,
    hasList: blocks.some(block => block.paragraph.bullet),
  };
}

/**
 * Sends each change in its own request, because Google Docs shows the edits of one
 * request as one suggestion. Each request requires the revision left by the previous one.
 */
function sendChanges({ documentId, tabId, changes, total, revisionId }, deadline) {
  const cache = CacheService.getUserCache();
  cache.remove(unfinishedKey(documentId));
  let requiredRevisionId = revisionId;
  let next = 0;
  let busy = false;
  while (next < changes.length && Date.now() < deadline && !busy) {
    try {
      const { writeControl } = callDocsApi(`${documentId}:batchUpdate`, {
        requests: buildEdits(changes[next], tabId),
        writeControl: { writeMode: 'SUGGEST', requiredRevisionId },
      }, deadline);
      requiredRevisionId = writeControl.requiredRevisionId;
      next++;
    } catch (error) {
      if (!error.busy) {
        const sent = total - changes.length + next;
        const progress = sent === 0 ? ''
          : `Only ${sent} of ${total} changes were suggested, starting from the end of the passage. `;
        throw new Error(progress + error.message);
      }
      busy = true;
    }
  }
  const remaining = changes.slice(next);
  if (remaining.length > 0) {
    cache.put(unfinishedKey(documentId), JSON.stringify(
      { documentId, tabId, changes: remaining, total, revisionId: requiredRevisionId }),
    UNFINISHED_LIFETIME_S);
  }
  return { sent: total - remaining.length, total, busy };
}

/** Lists the changes from last to first, so that earlier positions stay valid. */
function findChanges({ text, start }, newText) {
  const changes = [];
  let index = start;
  diffWords(text, newText).forEach(segment => {
    const end = index + (isChange(segment) ? segment.old : segment.text).length;
    if (isChange(segment)) changes.unshift({ start: index, end, text: segment.new });
    index = end;
  });
  return changes;
}

/** Inserts the new text right after the text it replaces, which gives it the same style. */
function buildEdits({ start, end, text }, tabId) {
  const edits = [];
  if (text) edits.push({ insertText: { location: { index: end, tabId }, text } });
  if (end > start) {
    edits.push({ deleteContentRange: { range: { startIndex: start, endIndex: end, tabId } } });
  }
  return edits;
}

/**
 * Calls the Docs API directly, so that every field reaches the server or is rejected by it.
 * Google limits how many edits a person can send per minute. The call is repeated until
 * the deadline, and then fails with an error marked as busy.
 */
function callDocsApi(path, payload, deadline) {
  const options = {
    method: payload ? 'post' : 'get',
    contentType: 'application/json',
    headers: { Authorization: `Bearer ${ScriptApp.getOAuthToken()}` },
    muteHttpExceptions: true,
    ...(payload && { payload: JSON.stringify(payload) }),
  };
  let response = UrlFetchApp.fetch(API + path, options);
  while (response.getResponseCode() === 429 && Date.now() + QUOTA_WAIT_MS < deadline) {
    Utilities.sleep(QUOTA_WAIT_MS);
    response = UrlFetchApp.fetch(API + path, options);
  }
  const code = response.getResponseCode();
  if (code === 200) return JSON.parse(response.getContentText());
  const { error } = JSON.parse(response.getContentText());
  throw Object.assign(new Error(`Google Docs reported a problem: ${error.message}`), { busy: code === 429 });
}
