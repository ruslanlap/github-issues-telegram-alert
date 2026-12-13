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
      body: 'Keep "quotes" & <tags>.',
      html_url: 'https://github.com/owner/repo/issues/7'
    }
  });

  assert.match(text, /<b>🔵 ISSUE OPENED<\/b>/);
  assert.match(text, /<a href="https:\/\/github\.com\/alice">alice<\/a>/);
  assert.match(text, /<a href="https:\/\/github\.com\/owner\/repo">owner\/repo<\/a>/);
  assert.match(text, /<a href="https:\/\/github\.com\/owner\/repo\/issues\/7">#7 — Fix &lt;parser&gt; &amp; emoji 🧪<\/a>/);
  assert.ok(text.includes('Keep &quot;quotes&quot; &amp; &lt;tags&gt;.'));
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
    comment: { id: 8, body: '<comment>' }, sender: { login: 'dependabot[bot]' }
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
    body: "'".repeat(1498) + cluster + '& more',
    html_url: 'https://github.com/a/b/issues/1'
  };
  const message = formatMessage('issues', {
    action: 'opened', repository: { full_name: 'a/b' }, sender: { login: 'alice' }, issue
  });
  assert.ok(message.text.includes('&amp;'.repeat(498) + '…</a>'));
  assert.ok(message.text.includes('&#39;'.repeat(1498) + '…\n'));
  assert.doesNotMatch(message.text, /[👩🏽‍💻]/u);
  const decoded = message.text
    .replace(/<\/?b>|<a href="[^"]+">|<\/a>/g, '')
    .replace(/&amp;/g, '&').replace(/&#39;/g, "'");
  assert.equal(message.length, decoded.length);
  assert.ok(message.length <= 4096);
  assert.ok(message.text.length > 4096);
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
