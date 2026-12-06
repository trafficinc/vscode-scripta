const { test } = require('node:test');
const assert = require('node:assert/strict');
const { registerIntelliSense, isCodeAt } = require('../src/intellisense');

function harness(marked) {
  const offset = marked.indexOf('|');
  let source = marked.slice(0, offset) + marked.slice(offset + 1);
  const state = {};
  class Position {
    constructor(line, character) { Object.assign(this, { line, character }); }
  }
  const document = {
    getText: () => source,
    lineAt: line => ({ text: source.split('\n')[line] }),
    offsetAt: position => source.split('\n').slice(0, position.line).reduce((sum, line) => sum + line.length + 1, 0) + position.character,
    positionAt: offset => {
      const lines = source.slice(0, offset).split('\n');
      return new Position(lines.length - 1, lines.at(-1).length);
    },
  };
  const vscode = {
    Position,
    Range: class { constructor(start, end) { Object.assign(this, { start, end }); } },
    CompletionItem: class { constructor(label, kind) { Object.assign(this, { label, kind }); } },
    CompletionItemKind: { Function: 1, Keyword: 2, Variable: 3, Class: 4, Interface: 5 },
    SymbolKind: { Function: 1, Class: 2, Interface: 3, Method: 4 },
    DocumentSymbol: class { children = []; constructor(name, detail, kind, range, selectionRange) { Object.assign(this, { name, detail, kind, range, selectionRange }); } },
    SignatureHelp: class {},
    SignatureInformation: class { constructor(label, documentation) { Object.assign(this, { label, documentation }); } },
    ParameterInformation: class { constructor(label) { this.label = label; } },
    SnippetString: class {
      value = ''; index = 0;
      appendText(text) { this.value += text; return this; }
      appendPlaceholder(text) { this.value += '${' + (++this.index) + ':' + text.replace(/[$}\\]/g, '\\$&') + '}'; return this; }
      appendTabstop(index) { this.value += '$' + index; return this; }
    },
    MarkdownString: class {
      value = '';
      appendCodeblock(text, language) { this.value += '```' + language + '\n' + text + '\n```'; }
      appendMarkdown(text) { this.value += text; }
    },
    Hover: class { constructor(contents, range) { Object.assign(this, { contents, range }); } },
    languages: {
      registerDocumentSymbolProvider(selector, provider) { state.outline = provider; return { dispose() { state.outlineDisposed = true; } }; },
      registerSignatureHelpProvider(selector, provider) { state.signature = provider; return { dispose() { state.signatureDisposed = true; } }; },
      registerCompletionItemProvider(selector, provider, ...triggers) {
        Object.assign(state, { selector, completion: provider, triggers }); return { dispose() { state.completionDisposed = true; } };
      },
      registerHoverProvider(selector, provider) {
        state.hover = provider; return { dispose() { state.hoverDisposed = true; } };
      },
    },
  };
  const context = { subscriptions: [] };
  registerIntelliSense(vscode, context);
  const position = document.positionAt(offset);
  const token = { isCancellationRequested: false };
  return { state, token, completions: () => state.completion.provideCompletionItems(document, position, token),
    setSource: value => { source = value; },
    hover: () => state.hover.provideHover(document, position, token),
    signature: () => state.signature.provideSignatureHelp(document, position, token),
    outline: () => state.outline.provideDocumentSymbols(document, token),
    insert(item) {
      return source.slice(0, document.offsetAt(item.range.start)) + (item.insertText.value ?? item.insertText)
        + source.slice(document.offsetAt(item.range.end));
    },
    dispose: () => context.subscriptions.forEach(item => item.dispose()),
  };
}

test('completion inserts calls, required placeholders and keywords without a runtime or trusted workspace', () => {
  const h = harness('// Source\nle|');
  assert.deepEqual(h.state.selector, { language: 'scripta' });
  assert.deepEqual(h.state.triggers, [':', '$']);
  const items = h.completions();
  const len = items.find(item => item.label === 'len');
  assert.equal(h.insert(len), '// Source\nlen(${1:\\$value})$0');
  assert.match(len.documentation.value, /Unicode scalar/);
  assert.ok(items.some(item => item.label === 'foreach' && item.insertText === 'foreach'));
  assert.ok(items.some(item => item.label === 'class'));
  assert.ok(items.some(item => item.label === 'File::read'));
  h.dispose();
  assert.equal(h.state.completionDisposed, true);
  assert.equal(h.state.hoverDisposed, true);
  assert.equal(h.state.outlineDisposed, true);
  assert.equal(h.state.signatureDisposed, true);
});

test('module completion replaces the method only and omits optional arguments', () => {
  const h = harness('// Source\nString :: sub|string');
  const items = h.completions();
  assert.ok(items.length > 0);
  assert.ok(items.every(item => item.detail.startsWith('String::')));
  const substring = items.find(item => item.label === 'substring');
  assert.equal(h.insert(substring), '// Source\nString :: substring(${1:\\$text}, ${2:\\$start})$0');
  const empty = harness('Map::|');
  assert.equal(empty.insert(empty.completions().find(item => item.label === 'create')), 'Map::create()$0');
  assert.deepEqual(harness('Unknown::|').completions(), []);
  assert.deepEqual(harness('String:|').completions(), []);
});

test('completion reuses existing parentheses and replaces a word around the cursor', () => {
  const h = harness('String::tr|im ($text)');
  assert.equal(h.insert(h.completions().find(item => item.label === 'trim')), 'String::trim ($text)');
  const global = harness('le|n($items)');
  assert.equal(global.insert(global.completions().find(item => item.label === 'len')), 'len($items)');
});

test('literal and comment states survive multiline text, escapes and CRLF and recover after closing', () => {
  for (const source of ['"unfinished', "'unfinished", '"first\nsecond', "'first\nsecond", '// text', '# text', '\uFEFF#!/usr/bin/env scripta',
    '/* first\nsecond', '"escaped\\"quote', "'escaped\\'quote", '/* text *']) {
    assert.equal(isCodeAt(source, source.length), false, source);
    assert.deepEqual(harness(source + '|').completions(), [], source);
  }
  for (const source of ['"done";', "'done';", '/* done */', '// text\n', '# text\r\n', '"backslash\\\\";', '"# /* literal */";']) {
    assert.equal(isCodeAt(source, source.length), true, source);
    assert.ok(harness(source + '|').completions().length, source);
  }
});

test('built-ins are not suggested as variables, instance members or declaration names', () => {
  for (const source of ['$le|', '$object->re|', '$object-> re|', 'function le|', 'class Fi|', 'new Fi|', '$File::re|', 'Other::File::re|']) {
    assert.deepEqual(harness(source).completions(), [], source);
  }
});

test('hover explains global and qualified built-ins, with context limitations', () => {
  assert.match(harness('le|n($items)').hover().contents.value, /len\(value\): int/);
  assert.match(harness('// Source\nString :: tr|im($text)').hover().contents.value, /Removes Unicode whitespace/);
  assert.match(harness('Session::st|art()').hover().contents.value, /only in a web request/);
  assert.match(harness('Sqlite::op|en($path)').hover().contents.value, /SQLite enabled/);
  for (const source of ['$le|n', '$object->le|n()', 'Unknown::le|n()', '// le|n()', '/* le|n() */', '"le|n()"',
    '"first\nle|n()"', 'function le|n()', 'nothingHe|re()', '"String" :: tr|im()']) {
    assert.equal(harness(source).hover(), undefined, source);
  }
});

test('cancelled editor requests return no results', () => {
  const h = harness('le|n');
  h.token.isCancellationRequested = true;
  assert.deepEqual(h.completions(), []);
  assert.equal(h.hover(), undefined);
});

test('current-file declarations complete calls and classes, ignoring strings and comments', () => {
  const h = harness('function greet($name: string, $options = [1, 2]) { return $name; }\n// function fake() {}\n"class Fake {}";\nclass Person {}\ngr|');
  const items = h.completions();
  assert.equal(h.insert(items.find(i => i.label === 'greet')).split('\n').at(-1), 'greet(${1:\\$name})$0');
  assert.ok(items.some(i => i.label === 'Person'));
  assert.ok(!items.some(i => i.label === 'fake' || i.label === 'Fake'));
  const constructor = harness('class Person {}\nnew Pe|rson()');
  assert.equal(constructor.insert(constructor.completions()[0]), 'class Person {}\nnew Person()');
  assert.deepEqual(harness('class Person { function work() {} }\nwo|').completions().filter(i => i.label === 'work'), []);
});

test('variable completion uses parameters and earlier references in the same function', () => {
  const h = harness('$global = 1; function other($hidden) { $secret = 2; }\nfunction work($name) { $local = 1; $lo|cal; }');
  const items = h.completions();
  assert.deepEqual(items.map(i => i.label).sort(), ['$local', '$name']);
  assert.match(h.insert(items.find(i => i.label === '$local')), /\$local; }$/);
  assert.deepEqual(harness('$existing = 1; // $fake\n"$string"; $e|').completions().map(i => i.label), ['$existing']);
});

test('outline nests class methods and local functions and retains unfinished bodies', () => {
  const h = harness('// class Fake {}\nclass Person { function greet($name) { function nested() {} } }\ninterface Named { function name(); }\nfunction unfinished() { |');
  const symbols = h.outline();
  assert.deepEqual(symbols.map(s => s.name), ['Person', 'Named', 'unfinished']);
  assert.equal(symbols[0].children[0].name, 'greet');
  assert.equal(symbols[0].children[0].children[0].name, 'nested');
  assert.equal(symbols[1].children[0].name, 'name');
  assert.equal(symbols[0].selectionRange.start.character, 6);
  assert.equal(symbols[0].children[0].kind, 4);
});

test('signature help handles built-ins, local signatures, nesting, literals and defaults', () => {
  const h = harness('String::substring("a,b", len([1, 2]), |');
  assert.match(h.signature().signatures[0].label, /String::substring/);
  assert.equal(h.signature().activeParameter, 2);
  assert.equal(harness('String::substring(len(|').signature().signatures[0].label, 'len(value): int');
  const local = harness('function greet($name: string, $options = [1, 2], ...$rest) {}\ngreet("A", |');
  assert.equal(local.signature().activeParameter, 1);
  const signature = local.signature().signatures[0];
  assert.deepEqual(signature.parameters.map(p => signature.label.slice(...p.label)), ['$name: string', '$options = [1, 2]', '...$rest']);
  for (const text of ['len("unfinished|', '// len(|', 'function len(|', '$object->len(|', '$String::substring(|', 'unknown(|', 'len([1, |', 'len(1); |']) {
    assert.equal(harness(text).signature(), undefined, text);
  }
});

test('cancelled outline and signature requests return no results', () => {
  const h = harness('function work() {}\nlen(|');
  h.token.isCancellationRequested = true;
  assert.deepEqual(h.outline(), []);
  assert.equal(h.signature(), undefined);
});

test('scanner cache follows unsaved edits and outline positions use UTF-16 across CRLF', () => {
  const h = harness('function before() {}\nbe|');
  assert.ok(h.completions().some(i => i.label === 'before'));
  h.setSource('function afterx() {}\nbe');
  assert.ok(h.completions().some(i => i.label === 'afterx'));
  assert.ok(!h.completions().some(i => i.label === 'before'));
  assert.equal(h.outline()[0].name, 'afterx');
  const unicode = harness('"😀"; function greet() {}\r\nclass Person {}|').outline();
  assert.equal(unicode[0].selectionRange.start.character, 15);
  assert.equal(unicode[1].selectionRange.start.line, 1);
});
