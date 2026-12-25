const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const source = ['Diff.gs', 'Suggest.gs', 'Code.gs']
  .map(name => fs.readFileSync(path.join(__dirname, '..', name), 'utf8')).join('\n');

/** Records what is set on each card object, so that a test can read the finished card. */
const fakeCardService = new Proxy({}, {
  get: (_, name) => {
    if (!name.startsWith('new')) return new Proxy({}, { get: (__, value) => value });
    return () => {
      const node = { type: name.slice(3), props: {} };
      const api = new Proxy(node, {
        get: (target, key) => {
          if (key in target) return target[key];
          if (key === 'build') return () => api;
          return value => {
            (target.props[key] ||= []).push(value);
            return api;
          };
        },
      });
      return api;
    };
  },
});

/** Lists the text, input value and buttons of a card, in order. */
function describe(root) {
  const card = { texts: [], buttons: [], input: undefined };
  const visit = ({ type, props }) => {
    if (type === 'TextParagraph') card.texts.push(props.setText[0]);
    if (type === 'TextInput') [card.input] = props.setValue;
    if (type === 'TextButton') {
      const action = props.setOnClickAction[0].props;
      card.buttons.push({ label: props.setText[0], run: action.setFunctionName[0], parameters: action.setParameters[0] });
      return;
    }
    Object.values(props).flat().filter(value => value?.props).forEach(visit);
  };
  visit(root);
  return card;
}

/**
 * Simulates a one-tab document. Suggested deletions keep their place in the text, as in
 * the Docs API. The selection runs from one [paragraph, offset] to another, inclusive.
 */
function simulate(paragraphs, options = {}) {
  const {
    from = [0, 0], to = [paragraphs.length - 1, Infinity],
    runs = {}, bullets = false, tableAt, editedBeforeWrite = Infinity, busyReplies = 0, rangeShift = 0, msPerWrite = 0,
  } = options;
  const chars = `${paragraphs.join('\n')}\n`.split('').map(c => ({ c }));
  const startOf = i => 1 + paragraphs.slice(0, i).reduce((n, p) => n + p.length + 1, 0);
  const names = new Map();
  let revision = 1;
  let writes = 0;
  let busy = busyReplies;
  let clock = 0;
  const cache = new Map();
  let properties = {};

  const rangeElements = paragraphs.flatMap((p, i) => {
    if (i < from[0] || i > to[0]) return [];
    const first = i === from[0] ? from[1] : 0;
    const last = i === to[0] ? Math.min(to[1], p.length - 1) : p.length - 1;
    const element = { index: i, editAsText: () => ({ getText: () => p }), asText: () => element };
    return [{
      getElement: () => element,
      isPartial: () => first > 0 || last < p.length - 1,
      getStartOffset: () => first,
      getEndOffsetInclusive: () => last,
    }];
  });
  const tab = {
    newRange: () => {
      const ranges = [];
      const builder = {
        addElement(element, first = 0, last = paragraphs[element.index].length) {
          const base = startOf(element.index) + rangeShift;
          ranges.push({ startIndex: base + first, endIndex: base + last + 1 });
          return builder;
        },
        build: () => ranges,
      };
      return builder;
    },
    addNamedRange: (name, ranges) => names.set(name, ranges),
  };
  const content = () => paragraphs.map((p, i) => {
    const startIndex = startOf(i);
    const endIndex = startIndex + p.length + 1;
    if (i === tableAt) return { startIndex, endIndex, table: {} };
    const kind = runs[i]?.object ? { inlineObjectElement: {} } : { textRun: { content: `${p}\n`, ...runs[i] } };
    return { startIndex, endIndex, paragraph: { elements: [{ startIndex, endIndex, ...kind }], ...(bullets && { bullet: {} }) } };
  });
  const fetch = (url, { payload }) => {
    const reply = (code, body) => ({ getResponseCode: () => code, getContentText: () => JSON.stringify(body) });
    if (!payload) {
      const namedRanges = Object.fromEntries([...names].map(([name, ranges]) => [name, { namedRanges: [{ ranges }] }]));
      return reply(200, { revisionId: `r${revision}`, tabs: [{ tabProperties: { tabId: 't.0' }, documentTab: { body: { content: content() }, namedRanges } }] });
    }
    const { requests, writeControl = {} } = JSON.parse(payload);
    if (writeControl.writeMode === 'SUGGEST') {
      if (busy-- > 0) return reply(429, { error: { message: 'Quota exceeded.' } });
      if (writes++ === editedBeforeWrite) revision++;
      clock += msPerWrite;
    }
    if (writeControl.requiredRevisionId && writeControl.requiredRevisionId !== `r${revision}`) {
      return reply(400, { error: { message: 'The document changed.' } });
    }
    for (const { insertText, deleteContentRange, deleteNamedRange } of requests) {
      if (deleteNamedRange) {
        names.delete(deleteNamedRange.name);
        continue;
      }
      assert.equal(writeControl.writeMode, 'SUGGEST');
      if (insertText) {
        assert.ok(insertText.location.index <= chars.length, 'inserts before the final newline');
        chars.splice(insertText.location.index - 1, 0, ...insertText.text.split('').map(c => ({ c, inserted: true, id: writes })));
      } else {
        const { startIndex, endIndex } = deleteContentRange.range;
        assert.ok(startIndex < endIndex && endIndex <= chars.length, 'keeps the final newline');
        chars.slice(startIndex - 1, endIndex - 1).forEach(x => { x.deleted = true; x.id = writes; });
      }
    }
    revision++;
    return reply(200, { writeControl: { requiredRevisionId: `r${revision}` } });
  };
  const doc = {
    getId: () => 'doc',
    getSelection: () => ({ getRangeElements: () => rangeElements }),
    getActiveTab: () => ({ asDocumentTab: () => tab }),
    saveAndClose() {},
  };
  const context = vm.createContext({
    DocumentApp: { getActiveDocument: () => doc },
    Utilities: { getUuid: () => 'id', sleep: ms => { clock += ms; } },
    Date: { now: () => clock },
    CardService: fakeCardService,
    CacheService: { getUserCache: () => ({
      get: key => cache.get(key) ?? null,
      put: (key, value) => cache.set(key, value),
      remove: key => cache.delete(key),
    }) },
    PropertiesService: { getUserProperties: () => ({
      getProperties: () => ({ ...properties }),
      setProperties(values, deleteAllOthers) {
        for (const value of Object.values(values)) assert.ok(Buffer.byteLength(value) <= 9216, 'fits in one property');
        const stored = Object.entries(values).map(([key, value]) => [key, Buffer.from(value).toString()]);
        properties = { ...(deleteAllOthers ? {} : properties), ...Object.fromEntries(stored) };
      },
    }) },
    ScriptApp: { getOAuthToken: () => 'token' },
    UrlFetchApp: { fetch },
  });
  vm.runInContext(source, context);
  let card = describe(context.onHomepage());
  /** Presses a button on the current card, with the given text in the box. */
  const press = (label, text = card.input) => {
    const button = card.buttons.find(b => b.label === label);
    assert.ok(button, `the card has a ${label} button`);
    const formInputs = text ? { text: { stringInputs: { value: [text] } } } : undefined;
    card = describe(context[button.run]({ commonEventObject: { formInputs, parameters: button.parameters } }));
    return card;
  };
  const join = keep => chars.filter(keep).map(x => x.c).join('').replace(/\n$/, '').split('\n');
  const byId = mark => {
    const groups = {};
    chars.filter(x => x[mark]).forEach(x => { groups[x.id] = (groups[x.id] || '') + x.c; });
    return Object.values(groups).reverse();
  };
  return {
    run: pasted => context.suggestChanges(pasted, 20000).sent,
    press,
    card: () => card,
    edit: () => { revision++; },
    accepted: () => join(x => !x.deleted),
    rejected: () => join(x => !x.inserted),
    added: () => byId('inserted'),
    removed: () => byId('deleted'),
    suggestions: () => new Set(chars.filter(x => x.id).map(x => x.id)).size,
    slept: () => clock,
    names,
  };
}

/** Runs a revision and checks that it can be accepted or rejected in full. */
function revise(paragraphs, pasted, expected, options) {
  const doc = simulate(paragraphs, options);
  const count = doc.run(pasted);
  assert.deepEqual(doc.accepted(), expected);
  assert.deepEqual(doc.rejected(), paragraphs);
  assert.equal(doc.suggestions(), count);
  assert.equal(doc.names.size, 0);
  return doc;
}

test('suggests each word-level change separately', () => {
  const doc = revise(['We utilize the very large dataset, as "planned".'],
    'We use the large dataset,\n  as "agreed" now.', ['We use the large dataset, as "agreed" now.']);
  assert.deepEqual(doc.removed(), ['utilize', 'very ', 'planned']);
});

test('changes only the selected parts of the first and last paragraphs', () => {
  revise(['Keep. Fix teh one.', 'Middle old.', 'Last teh end. Keep.'],
    'Fix the one.\n\nMiddle new.\n\nLast the end.',
    ['Keep. Fix the one.', 'Middle new.', 'Last the end. Keep.'], { from: [0, 6], to: [2, 12] });
});

test('adds and removes whole paragraphs, even when neighbors start and end alike', () => {
  const two = ['The cat sat.', 'The dog sat.'];
  const three = ['The cat sat.', 'The bird sat.', 'The dog sat.'];
  assert.deepEqual(revise(two, three.join('\n\n'), three).added(), ['The bird sat.\n']);
  assert.deepEqual(revise(three, two.join('\n\n'), two).removed(), ['The bird sat.\n']);
  assert.deepEqual(revise(three, three.slice(0, 2).join('\n\n'), three.slice(0, 2)).removed(), ['\nThe dog sat.']);
});

test('splits and merges paragraphs without repeating their text', () => {
  const whole = ['First point here. Second point there.'];
  const split = ['First point here.', 'Second point there.'];
  assert.deepEqual(revise(whole, split.join('\n\n'), split).added(), ['\n']);
  assert.deepEqual(revise(split, whole[0], whole).removed(), ['\n']);
});

test('keeps blank lines between paragraphs and adds them for new ones', () => {
  const doc = revise(['One old.', '', 'Two.'], 'One new.\n\nExtra.\n\nTwo.', ['One new.', '', 'Extra.', '', 'Two.']);
  assert.deepEqual(doc.added(), ['new', 'Extra.\n\n']);
});

test('reads single line breaks as wraps or paragraphs, depending on the selection', () => {
  revise(['One old line.'], 'One new\nline.', ['One new line.']);
  revise(['One old.', 'Two old.'], 'One new.\nTwo new.', ['One new.', 'Two new.']);
  revise(['One old.', 'Two old.'], 'One\nnew.\n\nTwo\nnew.', ['One new.', 'Two new.']);
});

test('drops Markdown markers that Docs shows as formatting', () => {
  revise(['Plan', 'Buy milk', 'Buy bread'], '## Plan\n- Buy oat milk\n- Buy bread', ['Plan', 'Buy oat milk', 'Buy bread'], { bullets: true });
  revise(['- typed item'], '- typed entry', ['- typed entry']);
});

test('exact text survives many kinds of edits', () => {
  const samples = [['a'], ['One two three.'], ['Two one, three four!', 'café 🎉 done'],
    ['cost 3.14 now', 'a', 'One two three.'], ['a', 'a', 'a'], ['well-known fact', 'cost 3.15', 'Two one.', 'a']];
  for (const a of samples) {
    for (const b of samples.filter(s => s !== a)) revise(a, b.join('\n\n'), b);
  }
});

test('waits and continues when Google limits the number of edits', () => {
  const doc = revise(['One two three.'], 'Uno two tres.', ['Uno two tres.'], { busyReplies: 2 });
  assert.equal(doc.slept(), 10000);
});

test('stops and says how far it got when someone edits partway through', () => {
  const doc = simulate(['One two three.'], { editedBeforeWrite: 1 });
  assert.throws(() => doc.run('Uno two tres.'), /Only 1 of 2 changes/);
  assert.deepEqual(doc.accepted(), ['One two tres.']);
  assert.equal(doc.names.size, 0);
});

const refusals = {
  'a position that does not match the selection': [{ rangeShift: 1 }, 'new text', /could not be matched/],
  'a document that changed in the meantime': [{ editedBeforeWrite: 0 }, 'new text', /document changed/],
  'existing suggestions': [{ runs: { 1: { suggestedInsertionIds: ['s'] } } }, 'new text', /existing suggestions/],
  'images and other objects': [{ runs: { 1: { object: true } } }, 'new text', /Select only text/],
  'tables': [{ tableAt: 1 }, 'new text', /outside tables/],
  'identical text': [{}, 'Some old text\n\nMore', /identical/],
};
for (const [reason, [options, pasted, message]] of Object.entries(refusals)) {
  test(`changes nothing and cleans up when it refuses ${reason}`, () => {
    const doc = simulate(['Some old text', 'More'], options);
    assert.throws(() => doc.run(pasted), message);
    assert.equal(doc.suggestions(), 0);
    assert.equal(doc.names.size, 0);
  });
}

test('stops before the time limit and continues where it left off', () => {
  const old = ['a1 same b1 same c1 same d1 same e1'];
  const doc = simulate(old, { msPerWrite: 8000 });
  const first = doc.press('Suggest changes', 'a2 same b2 same c2 same d2 same e2');
  assert.match(first.texts[1], /^3 of 5 changes/);
  assert.equal(doc.names.size, 0);
  const second = doc.press('Continue');
  assert.match(second.texts[1], /^Suggested 5 changes/);
  assert.ok(!second.buttons.some(b => b.label === 'Continue'));
  assert.deepEqual(doc.accepted(), ['a2 same b2 same c2 same d2 same e2']);
  assert.deepEqual(doc.rejected(), old);
  assert.equal(doc.suggestions(), 5);
});

test('offers to continue when Google stays busy', () => {
  const doc = simulate(['One two three.'], { busyReplies: 5 });
  const card = doc.press('Suggest changes', 'Uno two tres.');
  assert.match(card.texts[1], /^0 of 2 changes.*wait a minute/);
  doc.press('Continue');
  assert.deepEqual(doc.accepted(), ['Uno two tres.']);
});

test('does not continue in a document that was edited in between', () => {
  const doc = simulate(['a1 same b1 same c1 same d1'], { msPerWrite: 15000 });
  doc.press('Suggest changes', 'a2 same b2 same c2 same d2');
  doc.edit();
  assert.match(doc.press('Continue').texts[1], /Only 2 of 4 changes.*document changed/);
  assert.equal(doc.suggestions(), 2);
});

test('keeps the text in the box after an error', () => {
  const doc = simulate(['a <b> c']);
  const card = doc.press('Suggest changes', 'a <b> c');
  assert.equal(card.input, 'a <b> c');
  assert.match(card.texts[1], /identical/);
  assert.equal(card.texts.length, 2);
});

test('keeps a history that can be used again and cleared', () => {
  const long = `New <b>text</b>. ${'漢字🎉 '.repeat(1500)}🎉`;
  const doc = simulate(['Old text.']);
  const card = doc.press('Suggest changes', long);
  assert.equal(card.input, '');
  assert.ok(card.texts.at(-1).startsWith('New &lt;b&gt;text'));
  assert.equal(doc.press('Use again').input, long);
  assert.equal(doc.press('Clear history').input, long);
  assert.ok(!doc.card().buttons.some(b => b.label === 'Use again'));
});
