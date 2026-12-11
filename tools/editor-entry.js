// Bundled into public/vendor/editor.js (see tools/build-editor.sh).
// Exposes window.MemoEditor.create(element, options) → Tiptap editor with markdown in/out.
import { Editor, Extension } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import TextStyle from '@tiptap/extension-text-style';
import Color from '@tiptap/extension-color';
import Placeholder from '@tiptap/extension-placeholder';
import TaskList from '@tiptap/extension-task-list';
import TaskItem from '@tiptap/extension-task-item';
import Link from '@tiptap/extension-link';
import { Markdown } from 'tiptap-markdown';

const INDENT = '    '; // non-breaking spaces: never turn a paragraph into a code block

// Tab / Shift+Tab: nest list items, indent in code blocks, otherwise insert an indent.
const typeText = (editor, text) => { const { state, view } = editor; view.dispatch(state.tr.insertText(text, state.selection.from, state.selection.to).scrollIntoView()); return true; };

const TabKeys = Extension.create({
  name: 'tabKeys',
  addKeyboardShortcuts() {
    return {
      Tab: ({ editor }) => {
        if (editor.isActive('codeBlock')) return typeText(editor, '  ');
        if (editor.isActive('taskItem') && editor.commands.sinkListItem('taskItem')) return true;
        if (editor.isActive('listItem') && editor.commands.sinkListItem('listItem')) return true;
        if (editor.isActive('listItem') || editor.isActive('taskItem')) return true; // first item: keep focus
        return typeText(editor, INDENT);
      },
      'Shift-Tab': ({ editor }) => {
        if (editor.isActive('taskItem') && editor.commands.liftListItem('taskItem')) return true;
        if (editor.isActive('listItem') && editor.commands.liftListItem('listItem')) return true;
        // remove one indent before the cursor, if there is one
        const { state } = editor;
        const { from, empty } = state.selection;
        if (empty) {
          const before = state.doc.textBetween(Math.max(0, from - INDENT.length), from, '');
          if (before === INDENT) return editor.commands.deleteRange({ from: from - INDENT.length, to: from });
        }
        return true;
      },
    };
  },
});

function create(element, { content = '', placeholder = '', onUpdate, onSelection, onModEnter } = {}) {
  const ModEnter = Extension.create({
    name: 'modEnter',
    addKeyboardShortcuts() {
      return { 'Mod-Enter': () => { onModEnter && onModEnter(); return true; } };
    },
  });
  const editor = new Editor({
    element,
    extensions: [
      StarterKit.configure({ codeBlock: { HTMLAttributes: { spellcheck: 'false' } } }),
      TextStyle,
      Color,
      TaskList,
      TaskItem.configure({ nested: true }),
      Link.configure({ openOnClick: false, autolink: true }),
      Placeholder.configure({ placeholder }),
      Markdown.configure({ html: true, tightLists: true, linkify: true, breaks: false, transformPastedText: true }),
      TabKeys,
      ModEnter,
    ],
    content,
    onUpdate: () => onUpdate && onUpdate(),
    onSelectionUpdate: () => onSelection && onSelection(),
    onBlur: () => onSelection && setTimeout(onSelection, 0),
  });
  return editor;
}

const getMarkdown = (editor) => editor.storage.markdown.getMarkdown();

// Replace a range with plain text, keeping the marks (e.g. color) at its start.
const replaceText = (editor, from, to, text) => { const { state, view } = editor; view.dispatch(state.tr.insertText(text, from, to)); view.focus(); };

window.MemoEditor = { create, getMarkdown, replaceText, INDENT };
