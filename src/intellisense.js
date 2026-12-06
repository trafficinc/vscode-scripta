'use strict';
const catalog = require('./builtins.json');
const { scanDocument, visibleDeclarations, registerDocumentOutline } = require('./document-symbols');
const functions = new Map(catalog.functions.map(entry => [entry.name, entry]));

// Track only literal/comment boundaries, so incomplete programs need no parser.
// Scripta strings are literal and can span lines; # also covers shebangs.
function isCodeAt(source, offset) {
  let state = 'code';
  for (let i = 0; i < offset; i++) {
    const char = source[i];
    const next = source[i + 1];
    if (state === 'line') {
      if (char === '\n' || char === '\r') state = 'code';
    } else if (state === 'block') {
      if (char === '*' && next === '/' && i + 1 < offset) { state = 'code'; i++; }
    } else if (state === '"' || state === "'") {
      if (char === '\\') i++;
      else if (char === state) state = 'code';
    } else if (char === '"' || char === "'") state = char;
    else if (char === '#') state = 'line';
    else if (char === '/' && i + 1 < offset) {
      if (next === '/') { state = 'line'; i++; }
      else if (next === '*') { state = 'block'; i++; }
    }
  }
  return state === 'code';
}

function blockedPrefix(prefix) {
  return /(?:\$|->|::|\b(?:function|class|interface|new|extends|implements)\s+)\s*$/.test(prefix);
}

function documentation(vscode, entry) {
  const markdown = new vscode.MarkdownString();
  markdown.appendCodeblock(entry.signature, 'scripta');
  markdown.appendMarkdown('\n\n' + entry.description);
  return markdown;
}

function registerIntelliSense(vscode, context) {
  const cache = new WeakMap();
  function analyze(document) {
    const source = document.getText();
    if (cache.get(document)?.source !== source) cache.set(document, { source, ...scanDocument(source) });
    return cache.get(document);
  }
  registerDocumentOutline(vscode, context, analyze);
  // No process execution or disk access: also available in Restricted Mode and
  // untitled documents. Let VS Code select any document with this language ID.
  const selector = { language: 'scripta' };
  context.subscriptions.push(
    vscode.languages.registerCompletionItemProvider(selector, {
      provideCompletionItems(document, position, token) {
        if (token.isCancellationRequested) return [];
        const source = document.getText();
        const offset = document.offsetAt(position);
        if (!isCodeAt(source, offset)) return [];
        const prefix = /[A-Za-z0-9_]*$/.exec(source.slice(0, offset))[0];
        const start = offset - prefix.length;
        const before = source.slice(0, start);
        const qualified = /\b([A-Za-z_][A-Za-z0-9_]*)\s*::\s*$/.exec(before);
        const analysis = analyze(document);
        const locals = visibleDeclarations(analysis, offset);
        if (/\$$/.test(before)) {
          const range = new vscode.Range(document.positionAt(start), document.positionAt(offset + /^[A-Za-z0-9_]*/.exec(source.slice(offset))[0].length));
          const owner = at => analysis.declarations.filter(d => d.kind === 'function' && d.start < at && at < d.end).sort((a, b) => b.start - a.start)[0];
          const current = owner(offset);
          const names = new Set(current?.parameters.map(p => p.name) ?? []);
          for (const t of analysis.tokens) {
            if (t.start >= start - 1) break;
            if (/^\$[A-Za-z_][A-Za-z0-9_]*$/.test(t.text) && owner(t.start) === current) names.add(t.text);
          }
          return [...names].map(name => {
            const item = new vscode.CompletionItem(name, vscode.CompletionItemKind.Variable);
            item.range = range;
            item.insertText = name.slice(1);
            item.filterText = name.slice(1);
            item.detail = 'Current-file variable';
            return item;
          });
        }
        const classContext = /\b(new|extends|implements)\s+$/.exec(before);
        if (classContext) {
          return locals.filter(d => classContext[1] === 'implements' ? d.kind === 'interface' : d.kind === 'class').map(d => {
            const item = new vscode.CompletionItem(d.name, d.kind === 'interface' ? vscode.CompletionItemKind.Interface : vscode.CompletionItemKind.Class);
            item.range = new vscode.Range(document.positionAt(start), document.positionAt(offset + /^[A-Za-z0-9_]*/.exec(source.slice(offset))[0].length));
            item.insertText = d.name;
            item.detail = 'Current-file ' + d.kind;
            return item;
          });
        }
        if (qualified ? blockedPrefix(before.slice(0, qualified.index)) : blockedPrefix(before)) return [];
        // A colon triggers suggestions only after the complete :: operator.
        if (!qualified && /:\s*$/.test(before)) return [];
        const end = offset + /^[A-Za-z0-9_]*/.exec(source.slice(offset))[0].length;
        const range = new vscode.Range(document.positionAt(start), document.positionAt(end));
        const hasParenthesis = /^\s*\(/.test(source.slice(end));
        const items = [];
        const localFunctions = qualified ? [] : locals.filter(d => d.kind === 'function').map(d => ({
          name: d.name, signature: d.signature, description: 'Declared in this file.',
          parameters: d.parameters.map(p => ({ name: p.name.slice(1), optional: p.optional })),
        }));
        for (const entry of [...catalog.functions.filter(entry => !localFunctions.some(local => local.name === entry.name)), ...localFunctions]) {
          if (qualified && !entry.name.startsWith(qualified[1] + '::')) continue;
          const label = qualified ? entry.name.split('::')[1] : entry.name;
          const item = new vscode.CompletionItem(label, vscode.CompletionItemKind.Function);
          item.detail = entry.signature;
          item.documentation = documentation(vscode, entry);
          item.range = range;
          const snippet = new vscode.SnippetString();
          snippet.appendText(label);
          if (!hasParenthesis) {
            snippet.appendText('(');
            const required = entry.parameters.filter(parameter => !parameter.optional);
            required.forEach((parameter, index) => {
              if (index) snippet.appendText(', ');
              snippet.appendPlaceholder('$' + parameter.name);
            });
            snippet.appendText(')');
            snippet.appendTabstop(0);
          }
          item.insertText = snippet;
          items.push(item);
        }
        if (!qualified) {
          for (const declaration of locals.filter(d => d.kind !== 'function')) {
            const item = new vscode.CompletionItem(declaration.name, declaration.kind === 'class' ? vscode.CompletionItemKind.Class : vscode.CompletionItemKind.Interface);
            item.range = range;
            item.insertText = declaration.name;
            item.detail = 'Current-file ' + declaration.kind;
            items.push(item);
          }
          for (const keyword of catalog.keywords) {
            const item = new vscode.CompletionItem(keyword, vscode.CompletionItemKind.Keyword);
            item.range = range;
            item.insertText = keyword;
            items.push(item);
          }
        }
        return items;
      },
    }, ':', '$'),
    vscode.languages.registerSignatureHelpProvider(selector, {
      provideSignatureHelp(document, position, token) {
        if (token.isCancellationRequested) return;
        const source = document.getText();
        const offset = document.offsetAt(position);
        if (!isCodeAt(source, offset)) return;
        const analysis = analyze(document);
        const stack = [];
        for (let i = 0; i < analysis.tokens.length; i++) {
          const t = analysis.tokens[i];
          if (t.start >= offset) break;
          if (['(', '[', '{'].includes(t.text)) {
            const previous = analysis.tokens[i - 1];
            const qualifier = analysis.tokens[i - 2]?.text === '::' ? analysis.tokens[i - 3] : undefined;
            const blocked = ['function', '->', 'new', '::'].includes(analysis.tokens[i - 2]?.text) && !qualifier
              || qualifier && ['$', '->', '::'].includes(analysis.tokens[i - 4]?.text)
              || qualifier?.text.startsWith('$');
            stack.push({ delimiter: t.text, argument: 0, name: t.text === '(' && !blocked && /^[A-Za-z_][A-Za-z0-9_]*$/.test(previous?.text ?? '')
              ? (qualifier ? qualifier.text + '::' : '') + previous.text : undefined });
          } else if ([')', ']', '}'].includes(t.text)) {
            const expected = { ')': '(', ']': '[', '}': '{' }[t.text];
            if (stack.at(-1)?.delimiter === expected) stack.pop();
          } else if (t.text === ',' && stack.length) stack.at(-1).argument++;
        }
        const call = stack.at(-1);
        if (!call?.name) return;
        const declaration = visibleDeclarations(analysis, offset).find(d => d.kind === 'function' && d.name === call.name);
        const entry = declaration ? { signature: declaration.signature, parameters: declaration.parameters.map(p => ({ label: p.label })) }
          : functions.get(call.name);
        if (!entry) return;
        const help = new vscode.SignatureHelp();
        const signature = new vscode.SignatureInformation(entry.signature, entry.description);
        let parameterStart = entry.signature.indexOf('(') + 1;
        signature.parameters = entry.parameters.map(p => {
          const label = p.label ?? p.name;
          const start = entry.signature.indexOf(label, parameterStart);
          parameterStart = start + label.length;
          return new vscode.ParameterInformation(start < 0 ? label : [start, parameterStart]);
        });
        help.signatures = [signature];
        help.activeSignature = 0;
        help.activeParameter = Math.min(call.argument, Math.max(0, signature.parameters.length - 1));
        return help;
      },
    }, '(', ','),
    vscode.languages.registerHoverProvider(selector, {
      provideHover(document, position, token) {
        if (token.isCancellationRequested) return;
        const source = document.getText();
        const offset = document.offsetAt(position);
        if (!isCodeAt(source, offset)) return;
        const line = document.lineAt(position.line).text;
        const lineOffset = document.offsetAt(new vscode.Position(position.line, 0));
        const pattern = /\b[A-Za-z_][A-Za-z0-9_]*(?:\s*::\s*[A-Za-z_][A-Za-z0-9_]*)?/g;
        for (const match of line.matchAll(pattern)) {
          if (position.character < match.index || position.character >= match.index + match[0].length) continue;
          const start = lineOffset + match.index;
          if (!isCodeAt(source, start) || blockedPrefix(source.slice(0, start))) return;
          const entry = functions.get(match[0].replace(/\s/g, ''));
          if (!entry) return;
          return new vscode.Hover(documentation(vscode, entry),
            new vscode.Range(document.positionAt(start), document.positionAt(start + match[0].length)));
        }
      },
    }),
  );
}

module.exports = { registerIntelliSense, isCodeAt };
