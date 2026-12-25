const TOKEN = /[\p{L}\p{N}_]+(?:(?:['’]|[.,](?=\p{N}))[\p{L}\p{N}_]+)*|\n(?:\s*\n)?|[^\S\n]+|\S/gu;
const WORD = /[\p{L}\p{N}_]+/gu;
const SENTENCE_END = /(?<=[.!?]["'”’)\]]*\s+)|(?<=\n)/u;
const MAX_COMPARISONS = 2.5e7;

const isChange = segment => segment.type === 'change';
const countWords = text => (text.match(WORD) || []).length;

function appendSegment(segments, segment) {
  const last = segments[segments.length - 1];
  if (!last || last.type !== segment.type) segments.push({ ...segment });
  else if (isChange(segment)) {
    last.old += segment.old;
    last.new += segment.new;
  } else last.text += segment.text;
}

/** Paragraph breaks match each other whether or not a blank line is part of them. */
const isSameToken = (a, b) => a === b || (a[0] === '\n' && b[0] === '\n');

/** Aligns two token lists on their longest common subsequence. Equal text is taken from the first. */
function alignTokens(a, b) {
  const width = b.length + 1;
  if ((a.length + 1) * width > MAX_COMPARISONS) {
    throw new Error('This passage is too long. Select a shorter one.');
  }
  const common = new Uint16Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      common[i * width + j] = isSameToken(a[i], b[j])
        ? common[(i + 1) * width + j + 1] + 1
        : Math.max(common[(i + 1) * width + j], common[i * width + j + 1]);
    }
  }
  const segments = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && isSameToken(a[i], b[j])) {
      appendSegment(segments, { type: 'equal', text: a[i] });
      i++;
      j++;
    } else if (j === b.length
        || (i < a.length && common[(i + 1) * width + j] >= common[i * width + j + 1])) {
      appendSegment(segments, { type: 'change', old: a[i++], new: '' });
    } else {
      appendSegment(segments, { type: 'change', old: '', new: b[j++] });
    }
  }
  return segments;
}

/** Combines a run of segments into one change. */
function collapse(segments) {
  return {
    type: 'change',
    old: segments.map(s => (isChange(s) ? s.old : s.text)).join(''),
    new: segments.map(s => (isChange(s) ? s.new : s.text)).join(''),
  };
}

/**
 * Moves an added or removed passage that contains a paragraph break so that it covers
 * whole paragraphs, where the neighboring text allows it without altering the result.
 */
function snapToParagraphs(segments) {
  const texts = segments.map(s => ({ ...s }));
  texts.forEach((s, i) => {
    if (!isChange(s) || (s.old && s.new) || !`${s.old}${s.new}`.includes('\n')) return;
    const side = s.old ? 'old' : 'new';
    const before = i > 0 ? texts[i - 1].text : '';
    const after = i < texts.length - 1 ? texts[i + 1].text : '';
    const all = before + s[side] + after;
    const size = s[side].length;
    const isBreak = index => index < 0 || index >= all.length || all[index] === '\n';
    const isWhole = at => (isBreak(at - 1) && all[at + size - 1] === '\n')
      || (all[at] === '\n' && isBreak(at + size));
    let low = before.length;
    while (low > 0 && all[low - 1] === all[low + size - 1]) low--;
    let high = before.length;
    while (high + size < all.length && all[high] === all[high + size]) high++;
    for (let at = high; at >= low; at--) {
      if (isWhole(at)) {
        if (i > 0) texts[i - 1].text = all.slice(0, at);
        s[side] = all.slice(at, at + size);
        if (i < texts.length - 1) texts[i + 1].text = all.slice(at + size);
        return;
      }
    }
  });
  const result = [];
  texts.filter(s => isChange(s) || s.text).forEach(s => appendSegment(result, s));
  return result;
}

/** Joins changes separated only by spaces or a hyphen, so a replaced phrase is one change. */
function joinPhrases(segments) {
  const result = [];
  segments.forEach((s, i) => {
    const between = !isChange(s) && /^(?:[^\S\n]+|-)$/.test(s.text)
      && i > 0 && i < segments.length - 1;
    appendSegment(result, between ? collapse([s]) : s);
  });
  return result;
}

/** Shows a heavily rewritten sentence as one replacement, for readability. */
function collapseRewrittenSentences(segments) {
  const sentences = [[]];
  segments.forEach(s => {
    if (isChange(s) && /\n/.test(s.old + s.new)) {
      sentences.push([s], []);
      return;
    }
    const pieces = isChange(s) ? [s] : s.text.split(SENTENCE_END).map(text => ({ type: 'equal', text }));
    pieces.forEach((piece, i) => {
      if (i > 0) sentences.push([]);
      sentences[sentences.length - 1].push(piece);
    });
  });
  const result = [];
  sentences.forEach(sentence => {
    const first = sentence.findIndex(isChange);
    const end = sentence.map(isChange).lastIndexOf(true) + 1;
    const span = first < 0 ? [] : sentence.slice(first, end);
    const changes = span.filter(isChange);
    const kept = countWords(span.filter(s => !isChange(s)).map(s => s.text).join(' '));
    const changed = changes.reduce((n, s) => n + Math.max(countWords(s.old), countWords(s.new)), 0);
    const rewritten = changes.length >= 3 && kept * 2 < changed;
    const output = rewritten
      ? [...sentence.slice(0, first), collapse(span), ...sentence.slice(end)]
      : sentence;
    output.forEach(s => appendSegment(result, s));
  });
  return result;
}

/** Compares two texts by word, as a list of equal and change segments. */
function diffWords(oldText, newText) {
  const segments = alignTokens(oldText.match(TOKEN) || [], newText.match(TOKEN) || []);
  return collapseRewrittenSentences(joinPhrases(snapToParagraphs(segments)));
}
