// The owner UI's Markdown renderer (web/js/markdown.js, ADR-012): Joplin's syntax, built as DOM nodes so a body
// can never become HTML. Run against the fake DOM and checked as serialized HTML.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { html, installFakeDom } from '../helpers/fake-dom.mjs';

let fake;
let md;
before(async () => {
  fake = installFakeDom({});
  md = (await import('../../web/js/markdown.js')).renderMarkdown;
});
after(() => fake.restore());

const render = (text, handles = ['frontend']) => html(md(text, new Set(handles)));
const LINK = 'rel="noopener noreferrer nofollow" target="_blank"';

describe('blocks', () => {
  test('paragraphs, line breaks and headings', () => {
    assert.equal(render('one\ntwo\n\nthree'), '<p>one<br></br>two</p><p>three</p>');
    assert.equal(render('# Title\n## Sub ##\n###### Six'), '<h1>Title</h1><h2>Sub</h2><h6>Six</h6>');
    assert.equal(render('#nospace'), '<p>#nospace</p>', 'a heading needs a space');
    assert.equal(render('Title\n=====\nSub\n---'), '<h1>Title</h1><h2>Sub</h2>');
  });

  test('fenced code keeps its content literally', () => {
    assert.equal(render('```js\nconst a = **1** < 2; // @frontend\n<script>x</script>\n```'),
      '<pre><code class="language-js">const a = **1** &lt; 2; // @frontend\n&lt;script&gt;x&lt;/script&gt;</code></pre>');
    assert.equal(render('~~~\nplain\n~~~'), '<pre><code>plain</code></pre>');
    assert.equal(render('```\nnever closed\nstill code'), '<pre><code>never closed\nstill code</code></pre>');
  });

  test('lists: bullets, numbers, nesting, tasks and loose items', () => {
    assert.equal(render('- a\n- b\n  - b1\n  - b2\n- c'),
      '<ul><li>a</li><li>b<ul><li>b1</li><li>b2</li></ul></li><li>c</li></ul>');
    assert.equal(render('3. three\n4. four'), '<ol start="3"><li>three</li><li>four</li></ol>');
    assert.equal(render('1) one\n2) two'), '<ol><li>one</li><li>two</li></ol>');
    assert.equal(render('- [ ] todo\n- [x] done **well**'),
      '<ul class="tasks"><li class="task"><input type="checkbox" disabled></input> todo</li>' +
      '<li class="task"><input checked type="checkbox" disabled></input> done <strong>well</strong></li></ul>');
    assert.equal(render('- a\n\n- b'), '<ul><li><p>a</p></li><li><p>b</p></li></ul>');
    assert.equal(render('* star\n+ plus'), '<ul><li>star</li></ul><ul><li>plus</li></ul>', 'a new marker starts a new list');
  });

  test('tables, with alignment and inline formatting', () => {
    assert.equal(render('| Name | Size |  Note |\n|:-----|-----:|:----:|\n| `a` | 1 | **x** |\n| b | 22 |'),
      '<table><thead><tr><th class="align-left">Name</th><th class="align-right">Size</th><th class="align-center">Note</th></tr></thead>' +
      '<tbody><tr><td class="align-left"><code>a</code></td><td class="align-right">1</td><td class="align-center"><strong>x</strong></td></tr>' +
      '<tr><td class="align-left">b</td><td class="align-right">22</td><td class="align-center"></td></tr></tbody></table>');
    assert.equal(render('a | b\n--|--\n1 | 2'), '<table><thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table>');
    assert.equal(render('just | a pipe'), '<p>just | a pipe</p>');
  });

  test('blockquotes hold blocks; rules', () => {
    assert.equal(render('> quoted **text**\n> - item\n\nafter'), '<blockquote><p>quoted <strong>text</strong></p><ul><li>item</li></ul></blockquote><p>after</p>');
    assert.equal(render('a\n\n---\n\n***\nb'), '<p>a</p><hr></hr><hr></hr><p>b</p>');
  });
});

describe('inline', () => {
  test('Joplin\'s emphasis set', () => {
    assert.equal(render('**b** __b__ *i* _i_ ~~s~~ ==m== ++u++ x^2^ H~2~O `c`'),
      '<p><strong>b</strong> <strong>b</strong> <em>i</em> <em>i</em> <del>s</del> <mark>m</mark> <ins>u</ins> ' +
      'x<sup>2</sup> H<sub>2</sub>O <code>c</code></p>');
    assert.equal(render('***both*** and **bold with *em* inside**'),
      '<p><strong><em>both</em></strong> and <strong>bold with <em>em</em> inside</strong></p>');
  });

  test('what is not emphasis stays text', () => {
    assert.equal(render('snake_case_name and 2 * 3 * 4 and a ** b'), '<p>snake_case_name and 2 * 3 * 4 and a ** b</p>');
    assert.equal(render('\\*not em\\* and \\`not code\\`'), '<p>*not em* and `not code`</p>');
    assert.equal(render('a ^b c^ d'), '<p>a ^b c^ d</p>', 'no spaces inside sup');
    assert.equal(render('`**raw** @frontend`'), '<p><code>**raw** @frontend</code></p>');
    assert.equal(render('``a ` b``'), '<p><code>a ` b</code></p>');
  });

  test('links: http, https and mailto only, opening in a new tab', () => {
    assert.equal(render('[docs](https://example.com/a?b=1 "Title")'), `<p><a href="https://example.com/a?b=1" ${LINK} title="Title">docs</a></p>`);
    assert.equal(render('see https://example.com/x, then'), `<p>see <a href="https://example.com/x" ${LINK}>https://example.com/x</a>, then</p>`);
    assert.equal(render('<https://example.com>'), `<p><a href="https://example.com" ${LINK}>https://example.com</a></p>`);
    assert.equal(render('[mail](mailto:a@b.c)'), `<p><a href="mailto:a@b.c" ${LINK}>mail</a></p>`);
    assert.equal(render('[x](javascript:alert(1))'), '<p>x</p>', 'an unsafe link keeps only its text');
    assert.equal(render('[x](data:text/html,hi)'), '<p>x</p>');
    assert.equal(render('[**bold** link](https://e.com)'), `<p><a href="https://e.com" ${LINK}><strong>bold</strong> link</a></p>`);
  });

  test('images become links, so a message never makes the browser fetch anything', () => {
    assert.equal(render('![diagram](https://e.com/a.png)'), `<p><a class="md-image" href="https://e.com/a.png" ${LINK}>🖼 diagram</a></p>`);
    assert.equal(render('![x](javascript:1)'), '<p>🖼 x</p>');
  });

  test('HTML in a body is shown as text', () => {
    assert.equal(render('<b>hi</b> <img src=x onerror=alert(1)>'), '<p>&lt;b&gt;hi&lt;/b&gt; &lt;img src=x onerror=alert(1)&gt;</p>');
  });

  test('@mentions are marked in text, not in code or links', () => {
    assert.equal(render('hi @frontend and @ghost'), '<p>hi <span class="mention">@frontend</span> and <span class="mention unknown">@ghost</span></p>');
    assert.equal(render('**@frontend**'), '<p><strong><span class="mention">@frontend</span></strong></p>');
    assert.equal(render('[@frontend](https://e.com)'), `<p><a href="https://e.com" ${LINK}>@frontend</a></p>`);
  });

  test('long or odd input renders without hanging', () => {
    const started = Date.now();
    render(`${'*'.repeat(5000)} ${'_a'.repeat(3000)} ${'['.repeat(3000)}${'`'.repeat(3000)}\n${'> '.repeat(500)}x\n${'  - '.repeat(200)}y`);
    assert.ok(Date.now() - started < 2000, `took ${Date.now() - started} ms`);
  });
});
