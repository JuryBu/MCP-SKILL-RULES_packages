import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { extractContent } from "../src/extractor.ts";
import { extractXStructured, countMeaningfulBodyChars } from "../src/x-extractor.ts";

test("X 2026 DOM (no data-testid, no <time>, <html lang='zh-cn'>) extracts tweet bodies cleanly and strips avatars/composer/engagement", () => {
    const html = `<!doctype html>
    <html lang="zh-cn">
    <head><title>X 上的 jack：“just setting up my twttr” / X</title></head>
    <body>
      <nav role="navigation"><a href="/home">首页</a><a href="/explore">探索</a></nav>
      <main>
        <h2>发帖</h2>
        <h2>对话</h2>
        <article>
          <div>
            <a href="/jack"><img src="https://pbs.twimg.com/profile_images/1661201415899951105/azNjKOSH_normal.jpg" alt="@jack"></a>
            <a href="/jack"><div dir="auto">jack</div></a>
            <a href="/jack"><span dir="ltr">@jack</span></a>
            <button aria-label="关注 @jack">关注</button>
            <div>翻译自 英语</div>
            <button>显示原文</button>
            <div dir="auto">正在设置我的推特，欢迎来到最早的公开时间线测试。</div>
            <div>评价此翻译：</div>
            <button aria-label="易于理解">易于理解</button>
            <a href="/jack/status/20">4:50 · 2006年3月22日</a>
            <div role="group" aria-label="19263 条回复、133320 转帖、324884 次点赞、25465 次收藏">
              <button><span dir="ltr">1.9万</span></button>
              <button><span dir="ltr">13万</span></button>
              <button><span dir="ltr">32万</span></button>
            </div>
            <a href="/jack/status/20/quotes">查看引用</a>
            <div class="reply-composer">
              <a href="/viewer_account"><img src="https://pbs.twimg.com/profile_images/99999/viewer.jpg" alt="@viewer_account"></a>
              <div role="textbox" contenteditable="true">发布你的回复</div>
            </div>
          </div>
        </article>
        <article role="none">
          <div>
            <a href="/alice_dev"><img src="https://pbs.twimg.com/profile_images/111/a.jpg" alt="@alice_dev"></a>
            <a href="/alice_dev"><div dir="auto">Alice Developer</div></a>
            <a href="/alice_dev"><span dir="ltr">@alice_dev</span></a>
            <a href="/alice_dev/status/9001">2小时</a>
            <div dir="auto" lang="zh">这是一条带内联链接 <a href="https://example.org/spec">架构规范文档</a> 与话题 <a href="/hashtag/web">#web</a> 的真实回复正文。</div>
            <div role="group" aria-label="3 条回复、15 转帖、1819 次点赞">
              <button><span dir="ltr">3</span></button>
              <button><span dir="ltr">15</span></button>
            </div>
          </div>
        </article>
      </main>
      <aside role="complementary"><article><a href="/promo/status/7777">推广</a><div dir="auto">不该混入侧栏推广</div></article></aside>
    </body>
    </html>`;

    const dom = new JSDOM(html, { url: "https://x.com/jack/status/20" });
    const structured = extractXStructured(dom.window.document, "https://x.com/jack/status/20");
    assert.ok(structured);
    assert.equal(structured.isStatusDetailPage, true);
    assert.equal(structured.targetStatusId, "20");
    assert.equal(structured.tweets.length, 2, "must extract main tweet + reply, excluding sidebar article");
    assert.equal(structured.stats.tweetsWithBody, 2);

    const [main, reply] = structured.tweets;
    assert.equal(main.authorName, "jack");
    assert.equal(main.authorHandle, "jack");
    assert.equal(main.statusUrl, "https://x.com/jack/status/20");
    assert.equal(main.isTranslatedView, true);
    assert.ok(main.body.includes("正在设置我的推特，欢迎来到最早的公开时间线测试。"));
    assert.ok(!main.body.includes("viewer_account"));
    assert.ok(!main.body.includes("发布你的回复"));
    assert.ok(!main.body.includes("易于理解"));
    assert.equal(main.mediaUrls.length, 0, "profile_images avatars must be excluded");

    assert.equal(reply.authorHandle, "alice_dev");
    assert.ok(reply.body.includes("架构规范文档"));
    assert.ok(reply.body.includes("https://example.org/spec"));
    assert.ok(reply.body.includes("#web"));

    const extracted = extractContent(html, "https://x.com/jack/status/20");
    assert.ok(extracted.content.includes("## 主帖"));
    assert.ok(extracted.content.includes("## 回复"));
    assert.ok(extracted.content.includes("https://x.com/jack/status/20"));
    assert.ok(extracted.content.includes("正在设置我的推特，欢迎来到最早的公开时间线测试。"));
    assert.ok(extracted.content.includes("https://x.com/alice_dev/status/9001"));
    assert.ok(!extracted.content.includes("profile_images"));
    assert.ok(!extracted.content.includes("viewer_account"));
    assert.ok(!extracted.content.includes("不该混入侧栏推广"));
});

test("anti-false-positive: 8 long display names with ZERO tweet bodies produce 0 tweetsWithBody and never mistake author names for body", () => {
    const cards = Array.from({ length: 8 }, (_, idx) => `
      <article role="none">
        <a href="/photographer_${idx + 1}"><div dir="auto" lang="zh">河岸散步的摄影爱好者第${idx + 1}号长昵称</div></a>
        <a href="/photographer_${idx + 1}"><span dir="ltr">@photographer_${idx + 1}</span></a>
        <a href="/photographer_${idx + 1}/status/${5000 + idx}">1小时</a>
        <div role="group" aria-label="10 条回复、20 次点赞">
          <button><span dir="ltr">10</span></button>
          <button><span dir="ltr">20</span></button>
        </div>
      </article>
    `).join("\n");

    const html = `<!doctype html><html lang="zh-cn"><head><title>主页 / X</title></head><body><main>${cards}</main></body></html>`;
    const dom = new JSDOM(html, { url: "https://x.com/home" });
    const structured = extractXStructured(dom.window.document, "https://x.com/home");
    // 8 张全无正文、无引用、无媒体的空壳卡片必须全部拒绝，绝不能用长显示名冒充正文！
    assert.equal(structured, null, "cards with only long author names and no body/media/quote must NOT pass as valid tweets");

    const extracted = extractContent(html, "https://x.com/home");
    assert.ok(!extracted.content.includes("河岸散步的摄影爱好者第1号长昵称"), "extractContent must not pass author-only shell as tweet body");
    assert.ok(extracted.content.includes("未包含可确认的独立推文正文"));
});

test("media-only tweet keeps link & media URL without faking body text, while quote tweet separates main body from quoted body", () => {
    const html = `<!doctype html>
    <html lang="zh-cn">
    <head><title>主页 / X</title></head>
    <body>
      <main>
        <article role="none">
          <a href="/lens_studio"><div dir="auto">山谷航拍影像工作室长名字</div></a>
          <a href="/lens_studio"><span dir="ltr">@lens_studio</span></a>
          <a href="/lens_studio/status/8001">5分钟</a>
          <img src="https://pbs.twimg.com/media/G9SamplePhoto01.jpg?format=jpg&name=large" alt="山谷云海" />
          <div role="group" aria-label="5 条回复、88 次点赞"><button><span>88</span></button></div>
        </article>
        <article role="none">
          <a href="/commentator"><div dir="auto">技术评论员</div></a>
          <a href="/commentator"><span dir="ltr">@commentator</span></a>
          <a href="/commentator/status/8002">12分钟</a>
          <div dir="auto" lang="zh">这是主帖自己的深度点评正文，和下方引用帖必须清楚隔开。</div>
          <div role="link" tabindex="0">
            <a href="/origin_author"><div dir="auto">原作者账号</div></a>
            <a href="/origin_author"><span dir="ltr">@origin_author</span></a>
            <a href="/origin_author/status/7999">昨天</a>
            <div dir="auto" lang="zh">这是被引用原帖的独立正文内容，应该出现在引用区块里。</div>
          </div>
          <div role="group" aria-label="12 条回复、99 次点赞"><button><span>99</span></button></div>
        </article>
      </main>
    </body>
    </html>`;

    const dom = new JSDOM(html, { url: "https://x.com/home" });
    const structured = extractXStructured(dom.window.document, "https://x.com/home");
    assert.ok(structured);
    assert.equal(structured.stats.extractedTweets, 2);
    assert.equal(structured.stats.tweetsWithBody, 1);
    assert.equal(structured.stats.mediaOnlyTweets, 1);
    assert.equal(structured.stats.quotedTweets, 1);

    const [mediaOnly, quoted] = structured.tweets;
    assert.equal(mediaOnly.hasBody, false);
    assert.equal(mediaOnly.body, "");
    assert.equal(mediaOnly.mediaUrls.length, 1);
    assert.ok(mediaOnly.mediaUrls[0].includes("G9SamplePhoto01.jpg"));

    assert.equal(quoted.hasBody, true);
    assert.ok(quoted.body.includes("这是主帖自己的深度点评正文"));
    assert.ok(!quoted.body.includes("被引用原帖的独立正文内容"), "quoted body must not leak into main body");
    assert.ok(quoted.quote?.hasBody);
    assert.equal(quoted.quote?.statusUrl, "https://x.com/origin_author/status/7999");
    assert.ok(quoted.quote?.body.includes("被引用原帖的独立正文内容"));

    const md = extractContent(html, "https://x.com/home").content;
    assert.ok(md.includes("*(纯媒体帖，无文字正文)*"));
    assert.ok(md.includes("> **引用 原作者账号 (@origin_author)** (https://x.com/origin_author/status/7999)"));
    assert.ok(md.includes("> 这是被引用原帖的独立正文内容"));
});

test("legacy data-testid='tweet' + data-testid='tweetText' fixtures remain 100% compatible with long media URLs", () => {
    const longCover = `https://pbs.twimg.com/media/${"A1b2C3d4E5".repeat(16)}.jpg?format=jpg&name=orig`;
    const html = `<!doctype html>
    <html lang="en">
    <head><title>Timeline / X</title></head>
    <body>
      <main>
        <div data-testid="primaryColumn">
          <article data-testid="tweet">
            <div data-testid="User-Name"><span>Legacy Author</span><span>@legacy_dev</span></div>
            <a href="/legacy_dev/status/123456"><time datetime="2026-12-27T10:00:00Z">1h</time></a>
            <div data-testid="tweetText">Legacy tweet body text remains fully extracted alongside long media URLs.</div>
            <div data-testid="tweetPhoto"><img src="${longCover}" alt="cover" /></div>
          </article>
        </div>
      </main>
    </body>
    </html>`;

    const res = extractContent(html, "https://x.com/home");
    assert.ok(res.content.includes("Legacy Author (@legacy_dev)"));
    assert.ok(res.content.includes("https://x.com/legacy_dev/status/123456"));
    assert.ok(res.content.includes("Legacy tweet body text remains fully extracted alongside long media URLs."));
    assert.ok(res.content.includes(longCover));
    assert.ok(countMeaningfulBodyChars("Legacy tweet body @user https://t.co/abc 12345") >= 15);
});

test("mixed column (legacy data-testid='tweet' + new unlabelled <article> in same <main>) extracts BOTH without dropping the new card, and respects hidden collapsed content", () => {
    const html = `<!doctype html>
    <html lang="zh-cn">
    <head><title>主页 / X</title></head>
    <body>
      <main>
        <article data-testid="tweet">
          <div data-testid="User-Name"><span>旧结构作者</span><span>@legacy_one</span></div>
          <a href="/legacy_one/status/6101"><time>10m</time></a>
          <div data-testid="tweetText">第一张旧标志推文的真实正文内容，旧提取器只抓得到这张。</div>
        </article>
        <article role="none">
          <a href="/modern_two"><div dir="auto">新结构作者很长的展示名称</div></a>
          <a href="/modern_two"><span dir="ltr">@modern_two</span></a>
          <a href="/modern_two/status/6102">15分钟</a>
          <a href="/modern_two/status/6102/photo/1"><div dir="auto">链接内提示文案不应单独冒充独立正文</div></a>
          <div dir="auto" lang="zh">第二张无标志新推文的真实可见正文内容，旧算法因跳过 main 会直接丢掉这一整张卡。</div>
          <div dir="auto" lang="zh" hidden>未展开折叠区里的隐藏剧透文字HIDDEN_UNEXPANDED_991绝不能在展开前混入。</div>
          <div dir="auto" style="display:none">另一段隐藏样式文字HIDDEN_STYLE_992也不应出现。</div>
        </article>
      </main>
    </body>
    </html>`;

    const dom = new JSDOM(html, { url: "https://x.com/home" });
    const structured = extractXStructured(dom.window.document, "https://x.com/home");
    assert.ok(structured);
    assert.equal(structured.stats.extractedTweets, 2, "must extract BOTH legacy and modern cards in same column");
    assert.equal(structured.stats.tweetsWithBody, 2);

    const [legacyCard, modernCard] = structured.tweets;
    assert.equal(legacyCard.statusId, "6101");
    assert.ok(legacyCard.body.includes("第一张旧标志推文的真实正文内容"));

    assert.equal(modernCard.statusId, "6102");
    assert.ok(modernCard.body.includes("第二张无标志新推文的真实可见正文内容"));
    assert.ok(!modernCard.body.includes("链接内提示文案不应单独冒充独立正文"), "link-wrapped div[dir=auto] must not be treated as standalone tweet body");
    assert.ok(!modernCard.body.includes("HIDDEN_UNEXPANDED_991"), "hidden unexpanded block must not leak before expansion");
    assert.ok(!modernCard.body.includes("HIDDEN_STYLE_992"), "display:none block must not leak");

    const extracted = extractContent(html, "https://x.com/home");
    assert.ok(extracted.content.includes("第一张旧标志推文的真实正文内容"));
    assert.ok(extracted.content.includes("第二张无标志新推文的真实可见正文内容"));
    assert.ok(extracted.content.includes("https://x.com/modern_two/status/6102"));
    assert.ok(!extracted.content.includes("HIDDEN_UNEXPANDED_991"));
    assert.ok(!extracted.content.includes("HIDDEN_STYLE_992"));
});

test("JS-navigated quote card without inner /status/ link AND outer dir='auto' wrapper are handled cleanly", () => {
    const html = `<!doctype html>
    <html lang="zh-cn">
    <head><title>主页 / X</title></head>
    <body>
      <main>
        <article role="none">
          <div dir="auto">
            <a href="/wrapper_user"><img src="https://pbs.twimg.com/profile_images/22/u.jpg" alt="@wrapper_user"></a>
            <a href="/wrapper_user"><div dir="auto">外层包裹作者长名字</div></a>
            <a href="/wrapper_user"><span dir="ltr">@wrapper_user</span></a>
            <a href="/wrapper_user/status/7200">3分钟</a>
            <div dir="auto" lang="zh">外层带 dir=auto 时仍只提取这条真正的叶子正文，绝不把外层作者名混进正文。</div>
            <div role="link" tabindex="0">
              <img src="https://pbs.twimg.com/profile_images/33/q.jpg" alt="@quoted_js_user">
              <span>@quoted_js_user</span>
              <div dir="auto" lang="zh">无内嵌状态链接的 JS 跳转型引用帖正文同样应完整提取并隔离在引用块里。</div>
            </div>
            <div role="group" aria-label="2 条回复、6 次点赞"><button><span>6</span></button></div>
          </div>
        </article>
      </main>
    </body>
    </html>`;

    const dom = new JSDOM(html, { url: "https://x.com/home" });
    const structured = extractXStructured(dom.window.document, "https://x.com/home");
    assert.ok(structured);
    assert.equal(structured.tweets.length, 1);
    const [tweet] = structured.tweets;
    assert.equal(tweet.body, "外层带 dir=auto 时仍只提取这条真正的叶子正文，绝不把外层作者名混进正文。");
    assert.ok(!tweet.body.includes("外层包裹作者长名字"));
    assert.ok(tweet.quote?.hasBody);
    assert.equal(tweet.quote?.authorHandle, "quoted_js_user");
    assert.ok(tweet.quote?.body.includes("无内嵌状态链接的 JS 跳转型引用帖正文"));
});

test("adversarial status link order & ancestor hidden subtrees: nested quote before timestamp, inline body status link before timestamp, and hidden/aria-hidden/display:none ancestors", () => {
    const url = "https://x.com/alfa/status/100";
    const header = '<a href="/alfa"><div dir="auto">LongAuthorDisplayNotTweetBody</div></a><a href="/alfa">@alfa</a>';
    const own = '<a href="/alfa/status/100">2025年6月1日</a>';
    const nestedQuote = '<article><a href="/bravo">@bravo</a><a href="/bravo/status/200">2h</a><div dir="auto" lang="en">QuotedWordsNotThePrimaryBody</div></article>';
    const reply = '<article><a href="/charlie">@charlie</a><a href="/charlie/status/300">2h</a><div dir="auto" lang="en">OtherReplyTextSample</div></article>';

    // 1. Nested quoted <article> appears BEFORE the primary tweet's own timestamp link
    {
        const html = `<!doctype html><html lang="zh"><head><title>Test</title></head><body><main>
            <article>${header}<div dir="auto" lang="en">OriginalOwnBodySampleWithLetters</div>${nestedQuote}${own}</article>
            ${reply}
        </main></body></html>`;
        const dom = new JSDOM(html, { url });
        const res = extractXStructured(dom.window.document, url);
        assert.ok(res);
        assert.deepEqual(res.tweets.map(t => t.statusId), ["100", "300"]);
        const main = res.tweets[0];
        assert.equal(main.hasBody, true);
        assert.equal(main.body, "OriginalOwnBodySampleWithLetters");
        assert.ok(!main.body.includes("QuotedWordsNotThePrimaryBody"));
        assert.equal(main.quote?.statusId, "200");
        assert.equal(main.quote?.body, "QuotedWordsNotThePrimaryBody");
        const md = extractContent(html, url).content;
        assert.ok(md.includes("## 主帖"));
        assert.ok(md.includes("https://x.com/alfa/status/100"));
        assert.ok(md.includes("OriginalOwnBodySampleWithLetters"));
        assert.ok(md.includes("> QuotedWordsNotThePrimaryBody"));
    }

    // 2. Inline /status/ link inside tweet body appears BEFORE the primary tweet's own timestamp link
    {
        const html = `<!doctype html><html lang="zh"><head><title>Test</title></head><body><main>
            <article>${header}<div dir="auto" lang="en">OriginalOwnBodySampleWithLetters <a href="/bravo/status/200">quoted source</a></div>${own}</article>
        </main></body></html>`;
        const dom = new JSDOM(html, { url });
        const res = extractXStructured(dom.window.document, url);
        assert.ok(res);
        assert.deepEqual(res.tweets.map(t => t.statusId), ["100"]);
        assert.equal(res.tweets[0].hasBody, true);
        assert.ok(res.tweets[0].body.includes("OriginalOwnBodySampleWithLetters"));
        assert.ok(res.tweets[0].body.includes("quoted source"));
        assert.equal(res.tweets[0].quote, undefined, "inline body status link must not be misclassified as quote card");
        const md = extractContent(html, url).content;
        assert.ok(md.includes("OriginalOwnBodySampleWithLetters"));
    }

    // 3. Ancestor hidden / aria-hidden="true" / display:none / visibility:hidden replicas must all be dropped
    {
        const html = `<!doctype html><html lang="zh"><head><title>Test</title></head><body><main>
            <article>
                ${header}
                <div hidden><a href="/fake/status/999">1m</a><div dir="auto" lang="en">HiddenAttrReplica</div></div>
                <div aria-hidden="true"><div dir="auto" lang="en">AriaHiddenReplica</div></div>
                <div style="display: none"><div dir="auto" lang="en">DisplayNoneReplica</div></div>
                <div style="visibility: hidden"><div dir="auto" lang="en">VisibilityHiddenReplica</div></div>
                ${own}
                <div dir="auto" lang="en">VisiblePrimaryBodyOnly</div>
            </article>
        </main></body></html>`;
        const dom = new JSDOM(html, { url });
        const res = extractXStructured(dom.window.document, url);
        assert.ok(res);
        assert.deepEqual(res.tweets.map(t => t.statusId), ["100"]);
        assert.equal(res.tweets[0].body, "VisiblePrimaryBodyOnly");
        const md = extractContent(html, url).content;
        assert.ok(md.includes("VisiblePrimaryBodyOnly"));
        for (const forbidden of ["HiddenAttrReplica", "AriaHiddenReplica", "DisplayNoneReplica", "VisibilityHiddenReplica", "/fake/status/999"]) {
            assert.ok(!md.includes(forbidden), `must not leak ${forbidden}`);
        }
    }

    // 4. Detail targetStatusId only matches legitimate own-card candidates (never hijacks a reply quoting targetStatusId)
    {
        const html = `<!doctype html><html lang="zh"><head><title>Test</title></head><body><main>
            <article>
                <a href="/charlie">@charlie</a>
                <div dir="auto" lang="en">ReplyBodyQuotingTarget</div>
                <article><a href="/alfa">@alfa</a><a href="/alfa/status/100">2h</a><div dir="auto" lang="en">QuotedTargetBody</div></article>
                <a href="/charlie/status/300">1h</a>
            </article>
        </main></body></html>`;
        const dom = new JSDOM(html, { url });
        const res = extractXStructured(dom.window.document, url);
        assert.ok(res);
        assert.deepEqual(res.tweets.map(t => t.statusId), ["300"]);
        assert.equal(res.tweets[0].body, "ReplyBodyQuotingTarget");
        assert.equal(res.tweets[0].quote?.statusId, "100");
        assert.equal(res.tweets[0].quote?.body, "QuotedTargetBody");
    }

    // 5. Status detail page where target tweet is deleted / author-only shell and only replies exist must explicitly state target body is unconfirmed
    {
        const html = `<!doctype html><html lang="zh"><head><title>Test</title></head><body><main>
            <article>${header}${own}</article>
            ${reply}
        </main></body></html>`;
        const md = extractContent(html, url).content;
        assert.ok(!md.includes("## 主帖"), "must not pretend reply is main tweet");
        assert.ok(md.includes("未确认目标帖正文，以下为回复"), "must explicitly state target tweet body is unconfirmed");
        assert.ok(md.includes("## 回复"));
        assert.ok(md.includes("OtherReplyTextSample"));
        assert.ok(!md.includes("LongAuthorDisplayNotTweetBody"));
    }
});
