const { test } = require('node:test');
const assert = require('node:assert/strict');
const { format, formatMessage, appendToDigest } = require('./format');

test('renders every event in the Telegram HTML style with event-specific links', () => {
  const base = {repository:{full_name:'owner/repo',html_url:'https://github.com/owner/repo',stargazers_count:42},sender:{login:'alice'}};
  const issue = {number:7,title:'A title',body:'Details',html_url:'https://github.com/owner/repo/issues/7'};
  const cases = [
    ['star',{action:'created'},'⭐ NEW STAR','🌟 Total Stars: 42','https://github.com/owner/repo'],
    ['issues',{action:'opened',issue},'🔵 ISSUE OPENED','Details',issue.html_url],
    ['issue_comment',{action:'created',issue,comment:{body:'Comment',html_url:'https://github.com/owner/repo/issues/7#issuecomment-1'}},'💬 NEW COMMENT','Comment','#issuecomment-1'],
    ['pull_request',{action:'opened',pull_request:issue},'🔀 PR OPENED','Details',issue.html_url],
    ['pull_request',{action:'review_requested',pull_request:issue,requested_reviewer:{login:'bob'}},'👀 REVIEW REQUESTED','bob',issue.html_url],
    ['pull_request_review',{action:'submitted',pull_request:issue,review:{state:'approved',html_url:'https://github.com/owner/repo/pull/7#review-1'}},'📝 REVIEW SUBMITTED','approved','#review-1'],
    ['push',{ref:'refs/heads/main',commits:[{id:'abcdef123',message:'commit message'}],compare:'https://github.com/owner/repo/compare/a...b'},'📦 PUSH','abcdef1 commit message','/compare/'],
    ['check_run',{action:'completed',check_run:{name:'build',conclusion:'failure',html_url:'https://github.com/owner/repo/checks/1'}},'❌ CHECK FAILED','build','/checks/1'],
    ['workflow_run',{action:'completed',workflow_run:{name:'ci',conclusion:'failure',html_url:'https://github.com/owner/repo/actions/1'}},'❌ WORKFLOW FAILED','ci','/actions/1']
  ];
  for (const [event,payload,badge,detail,url] of cases) {
    const text = format(event,{...base,...payload});
    for (const part of [`<b>${badge}</b>`, '📁 <a href="https://github.com/owner/repo">owner/repo</a>', '<a href="https://github.com/alice">alice</a>', detail, url, '🕐']) assert.ok(text.includes(part), `${event}: missing ${part}: ${text}`);
  }
});

test('links the sender to their GitHub profile and escapes issue text', () => {
  const text = format('issues', {
    action: 'opened',
    repository: { full_name: 'owner/repo', html_url: 'https://github.com/owner/repo' },
    sender: { login: 'alice', html_url: 'https://github.com/alice' },
    issue: {
      number: 7,
      title: 'Fix <parser> & emoji 🧪',
      body: 'Keep <em>"quotes"</em> & &lt;tags&gt;.',
      html_url: 'https://github.com/owner/repo/issues/7'
    }
  });

  assert.match(text, /<b>🔵 ISSUE OPENED<\/b>/);
  assert.match(text, /<a href="https:\/\/github\.com\/alice">alice<\/a>/);
  assert.match(text, /<a href="https:\/\/github\.com\/owner\/repo">owner\/repo<\/a>/);
  assert.match(text, /<a href="https:\/\/github\.com\/owner\/repo\/issues\/7">#7 — Fix &lt;parser&gt; &amp; emoji 🧪<\/a>/);
  assert.ok(text.includes('Keep &quot;quotes&quot; &amp; &lt;tags&gt;.'));
});

const dependabotBody = [
  'Bumps [example](https://github.com/owner/example/compare/v1.0.0...(v1.1.0)) from `1.0.0` to **1.1.0**.',
  '<details data-label="Release > notes"><summary>Release notes</summary>',
  '<!-- </details> --><details><summary>Nested details</summary>Hidden</details>',
  '<p>Hidden changelog</p></details>',
  '<!-- dependabot metadata\n<details>hidden comment content\n-->',
  '### Compatibility ###',
  '<p>Handles <strong>A &amp; B</strong><br>See &quot;what&#39;s new&quot;.</p>',
  '<ul><li><p>First&nbsp;fix</p></li><li>Second fix</li></ul>',
  '- [Compare](https://github.com/owner/example/compare/v1.0.0...(v1.1.0))'
].join('\n');

test('cleans mixed Dependabot HTML and Markdown in opened and reopened PRs', () => {
  for (const action of ['opened', 'reopened']) {
    const text = format('pull_request', {
      action, repository: { full_name: 'owner/repo' }, sender: { login: 'dependabot[bot]' },
      pull_request: { number: 7, title: 'Bump example', body: dependabotBody }
    });
    assert.match(text, /href="https:\/\/github.com\/owner\/repo\/pull\/7"/);
    assert.match(text, /href="https:\/\/github.com\/apps\/dependabot">dependabot\[bot\]/);
    assert.equal(text.split('\n\n')[2], [
      '📖 Bumps example from 1.0.0 to 1.1.0.',
      'Compatibility',
      'Handles A &amp; B',
      'See &quot;what&#39;s new&quot;.',
      '• First fix…'
    ].join('\n'));
    assert.doesNotMatch(text, /Hidden|metadata|@dependabot|\/compare\//);
  }
});

test('closed and merged PRs and closed issues omit body excerpts', () => {
  const repository = { full_name: 'owner/repo' };
  const item = { number: 7, title: 'Bump example', body: dependabotBody };
  const cases = [
    ['pull_request', { pull_request: item }, '🔴 PR CLOSED', 'pull'],
    ['pull_request', { pull_request: { ...item, merged: true } }, '🟣 PR MERGED', 'pull'],
    ['issues', { issue: item }, '🟢 ISSUE CLOSED', 'issues']
  ];
  for (const [event, payload, badge, path] of cases) {
    const text = format(event, { action: 'closed', repository, ...payload });
    assert.ok(text.includes(`<b>${badge}</b>`));
    assert.ok(text.includes(`<a href="https://github.com/owner/repo/${path}/7">#7 — Bump example</a>`));
    assert.doesNotMatch(text, /📖|Bumps example|Compatibility/);
  }
});

test('comment excerpts preserve readable block breaks, bullets and escaped literals', () => {
  const repository = { full_name: 'owner/repo' };
  const issue = { number: 7, body: 'The issue body' };
  const comment = {
    id: 8,
    body: '## Result\r\n\r\n<div>  A  <b> B </b>  &nbsp; C </div>\r\n' +
      '- _See_ [the docs][docs] and &#x3c;b&#62; &apos;here&apos;\n' +
      '- ~~Old~~ `my_package`\n\n[docs]: https://example.com/docs'
  };
  const text = format('issue_comment', { action: 'created', repository, issue, comment });
  assert.ok(text.includes(
    '📖 Result\nA B C\n• See the docs and &lt;b&gt; &#39;here&#39;\n• Old my_package\n\n'
  ));
  assert.match(text, /href="https:\/\/github.com\/owner\/repo\/issues\/7#issuecomment-8"/);
  assert.doesNotMatch(text, /The issue body|example\.com/);
});

test('fenced code keeps literal details tags and the text after the fence', () => {
  for (const fence of ['```', '~~~~']) {
    const body = [
      `${fence}html`,
      '<details>',
      'console.log(1)',
      fence + fence[0],
      'Actual: crashes'
    ].join('\n');
    const text = format('issues', {
      action: 'opened', repository: { full_name: 'owner/repo' }, issue: { number: 7, body }
    });
    assert.equal(text.split('\n\n')[2], '📖 &lt;details&gt;\nconsole.log(1)\nActual: crashes');
  }
});

const markdownCodeCases = [
  ['a list item', ['- ```html', '  <details>', '  console.log(1)', '  ```', 'Actual: crashes'],
    '📖 • &lt;details&gt;\nconsole.log(1)\nActual: crashes'],
  ['a blockquote', ['> ```html', '> <details>', '> console.log(1)', '> ```', 'Actual: crashes'],
    '📖 &lt;details&gt;\nconsole.log(1)\nActual: crashes'],
  ['a fence ending at EOF', ['```html', '<details>', 'console.log(1)'],
    '📖 &lt;details&gt;\nconsole.log(1)'],
  ['a fence with an indented delimiter',
    ['```html', '    ```', '<details>', '   ```', 'Actual: crashes'],
    '📖 ```\n&lt;details&gt;\nActual: crashes'],
  ['a list fence with an indented delimiter',
    ['- ```html', '      ```', '  <details>', '     ```', 'Actual: crashes'],
    '📖 • ```\n&lt;details&gt;\nActual: crashes'],
  ['a fence opening in column four',
    ['   ~~~html', '<details>', '   ~~~', 'Actual: crashes'],
    '📖 &lt;details&gt;\nActual: crashes'],
  ['a tab-padded list fence',
    ['-\t```html', '\t<details>', '\t```', 'Actual: crashes'],
    '📖 • &lt;details&gt;\nActual: crashes'],
  ['a fence with three spaces inside a blockquote',
    ['>    ```html', '> <details>', '>    ```', 'Actual: crashes'],
    '📖 &lt;details&gt;\nActual: crashes'],
  ['a tab-indented fence inside a blockquote',
    ['>\t ~~~html', '> <details>', '>\t ~~~', 'Actual: crashes'],
    '📖 &lt;details&gt;\nActual: crashes'],
  ['a top-level fence with a tab-indented delimiter',
    ['```html', '\t```', '<details>', '```', 'Actual: crashes'],
    '📖 ```\n&lt;details&gt;\nActual: crashes'],
  ['a list continuation after a blank line',
    ['- Repro', '', '    ```html', '    <details>', '    ```', '', 'Actual: crashes'],
    '📖 • Repro\n&lt;details&gt;\nActual: crashes'],
  ['an ordered list continuation',
    ['123. Repro', '', '      ~~~html', '      <details>', '      ~~~', '', 'Actual: crashes'],
    '📖 123. Repro\n&lt;details&gt;\nActual: crashes'],
  ['a nested list continuation',
    ['- Repro', '  - Nested', '', '       ```html', '       <details>', '       ```', '',
      'Actual: crashes'],
    '📖 • Repro\n• Nested\n&lt;details&gt;\nActual: crashes'],
  ['an unclosed list continuation fence before an outdent',
    ['- Repro', '', '    ```html', '    <details>', '', '<p>Actual: crashes</p>'],
    '📖 • Repro\n&lt;details&gt;\nActual: crashes'],
  ['a multiline inline span', ['Try `<details>', '` then retry', 'Actual: crashes'],
    '📖 Try &lt;details&gt; then retry\nActual: crashes'],
  ['a multiline inline span with an overindented fence candidate',
    ['Try `<details>', '    ~~~example', '` then retry', 'Actual: crashes'],
    '📖 Try &lt;details&gt; ~~~example then retry\nActual: crashes'],
  ['a list span with an overindented fence candidate',
    ['- Try `<details>', '      ~~~example', '  ` then retry', 'Actual: crashes'],
    '📖 • Try &lt;details&gt; ~~~example then retry\nActual: crashes'],
  ['a list fence that interrupts inline span pairing',
    ['- Try `before', '    ~~~example', '    <details>', '    ~~~', '  ` then retry', 'Actual: crashes'],
    '📖 • Try `before\n&lt;details&gt;\n` then retry\nActual: crashes']
];

for (const [label, body, expected] of markdownCodeCases) {
  test(`keeps code in ${label}`, () => {
    const text = format('issues', {
      action: 'opened', repository: { full_name: 'owner/repo' },
      issue: { number: 7, body: body.join('\n') }
    });
    assert.equal(text.split('\n\n')[2], expected);
  });
}

test('indented delimiters do not open fences over a hidden changelog', () => {
  for (const [prefix, delimiter] of [
    ['    ', '```'], ['    ', '~~~'], ['\t', '```'], [' \t', '~~~'],
    ['>     ', '```'], ['    > ', '```'], ['>   \t', '~~~'], ['>\t  ', '~~~'], ['-     ', '```']
  ]) {
    const body = [
      'Repro', '', prefix + delimiter, '', '<details>',
      'Hidden changelog ' + 'extra detail '.repeat(60),
      '</details>', 'Actual: crashes'
    ].join('\n');
    const text = format('issues', {
      action: 'opened', repository: { full_name: 'owner/repo' }, issue: { number: 7, body }
    });
    assert.ok(text.includes('Actual: crashes'), JSON.stringify(prefix + delimiter));
    assert.doesNotMatch(text, /Hidden changelog|extra detail/);
  }
});

test('outdenting a nested list restores its parent fence limit, then the top-level limit', () => {
  const body = [
    '- Repro', '  - Nested', '', '  Parent step', '', '      ```',
    '', 'Outside the list', '', '    ```', '', '<details>',
    'Hidden changelog ' + 'extra detail '.repeat(60),
    '</details>', 'Actual: crashes'
  ].join('\n');
  const text = format('issues', {
    action: 'opened', repository: { full_name: 'owner/repo' }, issue: { number: 7, body }
  });
  assert.equal(text.split('\n\n')[2], '📖 • Repro\n• Nested\nParent step\nOutside the list\nActual: crashes');
  assert.doesNotMatch(text, /Hidden changelog|extra detail/);
});

test('a thematic break ends a list without establishing a new list continuation', () => {
  const body = [
    '- Repro', '', '- - -', '', '    ```', '',
    '  <details>Hidden changelog</details>', 'Actual: crashes'
  ].join('\n');
  const text = format('issues', {
    action: 'opened', repository: { full_name: 'owner/repo' }, issue: { number: 7, body }
  });
  assert.equal(text.split('\n\n')[2], '📖 • Repro\nActual: crashes');
  assert.doesNotMatch(text, /Hidden changelog/);
});

test('fence-like lines in a 60,000-character issue are handled within the excerpt limits', () => {
  const body = '```x\n'.repeat(12000);
  const started = performance.now();
  const text = formatMessage('issues', {
    action: 'opened', repository: { full_name: 'owner/repo' }, issue: { number: 7, body }
  });
  const elapsed = performance.now() - started;
  assert.equal(text.text.split('\n\n')[2], '📖 ' + '```x\n'.repeat(4) + '```x…');
  assert.ok(text.length <= 4096);
  // Leave ample headroom for CI while catching the previous repeated scans.
  assert.ok(elapsed < 750, `Formatting 60,000 characters took ${elapsed.toFixed(0)} ms`);
});

test('inline code keeps literal HTML and Markdown while real details are omitted', () => {
  const body = [
    'Try `<details> **literal** &amp;` and ``a ` b``.',
    '<details>Hidden `</details>` <p>Extra content</p></details>',
    'Actual: crashes'
  ].join('\n');
  const text = format('issue_comment', {
    action: 'created', repository: { full_name: 'owner/repo' },
    issue: { number: 7 }, comment: { id: 8, body }
  });
  assert.equal(text.split('\n\n')[2],
    '📖 Try &lt;details&gt; **literal** &amp;amp; and a ` b.\nActual: crashes');
});

test('an unclosed fence in raw details does not hide the text after the HTML block', () => {
  const body = [
    '<details>',
    '```html',
    '<details>Hidden nested text</details>',
    '<!-- </details> -->',
    'Hidden text',
    '</details>',
    'Actual: crashes'
  ].join('\n');
  const text = format('issues', {
    action: 'opened', repository: { full_name: 'owner/repo' }, issue: { number: 7, body }
  });
  assert.equal(text.split('\n\n')[2], '📖 Actual: crashes');
  assert.doesNotMatch(text, /Hidden/);
});

test('raw details close before visible inline code, even after stray backticks', () => {
  for (const lines of [
    ['Before', '<details>', 'Hidden `', '~~~example', 'Hidden tail </details>', 'Actual: `crashes`'],
    ['Before', '<details>', 'Hidden `', '<details>Hidden inner</details>',
      'Hidden outer </details><details>Hidden adjacent</details>', 'Actual: `crashes`'],
    ['Before', '<details>Hidden ` tail </details><details>Hidden adjacent `</details>Actual: `crashes`']
  ]) {
    const text = format('issues', {
      action: 'opened', repository: { full_name: 'owner/repo' }, issue: { number: 7, body: lines.join('\n') }
    });
    assert.equal(text.split('\n\n')[2], '📖 Before\nActual: crashes');
    assert.doesNotMatch(text, /Hidden|~~~example/);
  }
});

test('a fence after a blank line in details protects a literal closing tag', () => {
  const body = [
    '<details>',
    '',
    '```html',
    '</details>',
    '```',
    'Hidden text',
    '</details>',
    'Actual: crashes'
  ].join('\n');
  const text = format('issues', {
    action: 'opened', repository: { full_name: 'owner/repo' }, issue: { number: 7, body }
  });
  assert.equal(text.split('\n\n')[2], '📖 Actual: crashes');
  assert.doesNotMatch(text, /Hidden/);
});

test('excerpts preserve generic types and comparisons in code while stripping surrounding HTML', () => {
  const body = [
    '<p><strong>Use</strong> `Array<string>` instead of `Array<number>`.</p>',
    '```js',
    'a<b && c>d',
    '```',
    '<div>Actual result</div>'
  ].join('\n');
  const text = format('pull_request', {
    action: 'opened', repository: { full_name: 'owner/repo' },
    pull_request: { number: 7, body }
  });
  assert.equal(text.split('\n\n')[2], [
    '📖 Use Array&lt;string&gt; instead of Array&lt;number&gt;.',
    'a&lt;b &amp;&amp; c&gt;d',
    'Actual result'
  ].join('\n'));
});

test('hidden-only excerpts are omitted on reopened issues', () => {
  const text = format('issues', {
    action: 'reopened', repository: { full_name: 'owner/repo' },
    issue: { number: 7, body: '<!-- template --><DETAILS>Extra content</DETAILS>\n\n' }
  });
  assert.match(text, /🟡 ISSUE REOPENED/);
  assert.doesNotMatch(text, /📖|template|Extra content/);
});

test('validates GitHub destinations and continues to reliable fallbacks', () => {
  const repository = { full_name: 'owner/repo', html_url: 'https://github.com.evil.test/owner/repo' };
  const sender = { login: 'alice', html_url: 'https://github.com/someone-else' };
  const issue = { number: 7, title: 'Help', html_url: 'https://github.com/owner/repo/issues/7?x=1&y=2' };
  for (const html_url of [
    'javascript:alert(1)', 'https://elsewhere.test/7', 'https://github.com.evil.test/7',
    'https://github.com@elsewhere.test/7', 'https://someone@github.com/7',
    'https://github.com:444/7', 'https://github.com/\\evil.test/7',
    '//github.com/7', 'http://github.com/7', 'https://git\thub.com/7',
    'https://github.com/7\n'
  ]) {
    const text = format('issue_comment', { action: 'created', repository, sender, issue, comment: { html_url } });
    assert.deepEqual([...text.matchAll(/href="([^"]+)"/g)].map(match => match[1]), [
      'https://github.com/owner/repo', 'https://github.com/owner/repo/issues/7?x=1&amp;y=2',
      'https://github.com/alice'
    ], html_url);
  }
  const quoted = format('issues', {
    action: 'opened', repository, sender, issue: { ...issue, html_url: "https://github.com/owner/repo/issues/7#x'y" }
  });
  assert.match(quoted, /#x&#39;y"/);
});

test('partial events keep useful text and link to resources that can be identified', () => {
  const repository = { full_name: 'owner/repo' };
  const comment = format('issue_comment', {
    action: 'created', repository, issue: { number: 7, pull_request: {} },
    comment: { id: 8, body: '&lt;comment&gt;' }, sender: { login: 'dependabot[bot]' }
  });
  assert.match(comment, /href="https:\/\/github.com\/apps\/dependabot">dependabot\[bot\]<\/a>/);
  assert.match(comment, /href="https:\/\/github.com\/owner\/repo\/pull\/7#issuecomment-8"/);
  assert.match(comment, /&lt;comment&gt;/);
  const push = format('push', {
    repository: { full_name: '<unsafe>/repo' }, ref: 'refs/heads/fix<a&b>',
    pusher: { name: 'first <last>' }, commits: [null, { message: 'A & B\nsecond' }]
  });
  assert.match(push, /📁 &lt;unsafe&gt;\/repo/);
  assert.match(push, /Pusher: first &lt;last&gt;/);
  assert.match(push, /fix&lt;a&amp;b&gt;/);
  assert.match(push, /A &amp; B/);
  assert.doesNotMatch(push, /href=|second/);
  assert.match(format('star', { action: 'created', repository }), /From: Unknown/);
  assert.match(format('workflow_run', {
    action: 'completed', repository, workflow_run: { id: 9, conclusion: 'timed_out', name: '<workflow>' }
  }), /href="https:\/\/github.com\/owner\/repo\/actions\/runs\/9"/);
});

test('unsupported events and non-notifying actions are skipped', () => {
  const repository = { full_name: 'owner/repo' };
  assert.equal(format('toString', { repository }), null);
  assert.equal(format('issues', { action: 'edited', repository }), null);
  assert.equal(format('push', { commits: [], repository }), null);
  assert.equal(format('check_run', { action: 'completed', repository, check_run: { conclusion: 'success' } }), null);
});

test('clips before escaping and keeps whole graphemes, entities and tags', () => {
  const cluster = '👩🏽‍💻';
  const issue = {
    number: 1, title: '&'.repeat(498) + cluster + '& more',
    body: '&#39;'.repeat(348) + cluster + '& more',
    html_url: 'https://github.com/a/b/issues/1'
  };
  const message = formatMessage('issues', {
    action: 'opened', repository: { full_name: 'a/b' }, sender: { login: 'alice' }, issue
  });
  assert.ok(message.text.includes('&amp;'.repeat(498) + '…</a>'));
  assert.ok(message.text.includes('&#39;'.repeat(348) + '…\n'));
  assert.doesNotMatch(message.text, /[👩🏽‍💻]/u);
  const decoded = message.text
    .replace(/<\/?b>|<a href="[^"]+">|<\/a>/g, '')
    .replace(/&amp;/g, '&').replace(/&#39;/g, "'");
  assert.equal(message.length, decoded.length);
  assert.ok(message.length <= 4096);
  assert.match(message.text, /🕐.*\(Kyiv\)$/);
});

test('digest boundaries count parsed text and also cap the serialized HTML', () => {
  const part = { text: '&amp;'.repeat(1999), length: 1999 };
  assert.equal(appendToDigest(part, part).length, 4000);
  assert.equal(appendToDigest(part, { text: 'a'.repeat(2000), length: 2000 }), null);
  const longHref = { text: '<a href="' + 'a'.repeat(17000) + '">x</a>', length: 1 };
  assert.equal(appendToDigest(longHref, longHref), null);
});

test('star sender is a GitHub link without Telegram mention syntax', () => {
  const text = format('star', {
    action: 'created',
    repository: { full_name: 'ruslanlap/PowerToysRun-CheatSheets', stargazers_count: 24 },
    sender: { login: 'v124rd' }
  });
  assert.ok(text.includes('<a href="https://github.com/v124rd">v124rd</a>'));
  assert.doesNotMatch(text, /@v124rd/);
});
