import test from 'node:test';
import assert from 'node:assert/strict';
import { extractContent, stripHeavyNonContentTags } from '../src/extractor.ts';
import { capturePageHtmlWithShadowDom, detectPrimaryContentIframes } from '../src/shadow-dom.ts';

test('stripHeavyNonContentTags handles script literal <style>, code examples, attrs, nested svg and unclosed comments in linear O(N) time', () => {
    const bigStyle = `<style>${'.cls{color:#fff;margin:0;}'.repeat(3000)}</style >`;
    const scriptWithLiteralStyle = `<script>const cssInject = "<style>.a{}</st" + "yle>"; const junk = "${'x'.repeat(15000)}";</script \n>`;
    const decorativeSvg = `<svg viewBox="0 0 100 100">${'<path d="M0 0 L10 10 Z"/>'.repeat(60)}</svg>`;
    const nestedChartSvg = `<svg viewBox="0 0 200 100"><svg viewBox="0 0 50 50">${'<path d="M0 0 L5 5 Z"/>'.repeat(40)}</svg><text x="10" y="20">Q4 增长 42%</text></svg>`;
    const codeSample = `<pre><code>&lt;script&gt;ok&lt;/script&gt;<style>.keep-in-code{color:red}</style><script>const keepDemo = 1;</script></code></pre>`;
    const rawHtml = `<!doctype html><html><head><title>前端构建指南</title>${scriptWithLiteralStyle}${bigStyle}</head><body><!-- ${'comment '.repeat(400)} --><div data-tip="<!-- not a comment" data-css="<style>fake"><article><h1>前端构建指南</h1><p>这是一段夹在脚本与后续样式之间的关键正文，绝不可被跨标签吞噬。</p>${codeSample}${decorativeSvg}${nestedChartSvg}</article></div><style>.tail{display:block;}</style><noscript>需要 JS</noscript></body></html>`;

    const stripped = stripHeavyNonContentTags(rawHtml);
    assert.ok(stripped.length < rawHtml.length * 0.25, `expected >75% shrink, got ${stripped.length}/${rawHtml.length}`);
    assert.ok(stripped.includes('绝不可被跨标签吞噬'), 'literal "<style>" inside <script> must NEVER swallow real body up to tail </style>');
    assert.ok(stripped.includes('.keep-in-code{color:red}'), '<pre><code> examples must remain untouched');
    assert.ok(stripped.includes('const keepDemo = 1;'), 'code block script examples must remain untouched');
    assert.ok(stripped.includes('data-tip="<!-- not a comment"'), 'attribute values with <!-- must remain untouched');
    assert.ok(!stripped.includes('viewBox="0 0 100 100"'), 'large decorative svg without text should be removed');
    assert.ok(stripped.includes('Q4 增长 42%'), 'nested svg containing <text> must be preserved intact');
    assert.ok(!stripped.includes('.tail{display:block;}'), 'real tail <style> should be removed');

    // 畸形未闭合注释/标签线性性能测试（杜绝 O(N^2) 回溯卡顿）
    const malformed = '<!-- '.repeat(300) + '<style>'.repeat(200) + '<p>安全尾巴</p>';
    const t0 = performance.now();
    const resMalformed = stripHeavyNonContentTags(malformed);
    const elapsedMs = performance.now() - t0;
    assert.ok(elapsedMs < 150, `malformed HTML scan should finish in linear time, took ${elapsedMs.toFixed(1)}ms`);
    assert.ok(resMalformed.includes('安全尾巴'));
});

test('extractContent handles Bilibili video page with Shadow DOM comments, multi-container recs before comments, and no false ad- removal', () => {
    const html = `<!doctype html><html><head><title>深度学习实践教程_哔哩哔哩_bilibili</title>
    <style>${'.bili{display:block}'.repeat(3000)}</style>
    </head><body>
      <div class="bili-header">顶部导航</div>
      <div class="ad-report">广告横幅</div>
      <div id="viewbox_report">
        <h1>深度学习实践教程</h1>
        <div class="video-info-detail"><span class="upload-time">12.5万播放 · 2026-12-20</span></div>
      </div>
      <div class="up-info-container"><a href="https://space.bilibili.com/123">算法研究组</a></div>
      <div class="video-desc-container">
        <div id="v_desc"><span class="desc-read-more">本视频详细拆解 Transformer 显存优化与实战部署技巧，附完整代码说明。</span></div>
      </div>
      <div class="multi-page-v1">
        <div class="video-pod-head-title">合集目录</div>
        <ul><li>P1 环境搭建 08:12</li><li>P2 核心原理 15:40</li></ul>
      </div>
      <div class="bpx-player-container">播放器内部噪音</div>
      <div class="next-play">
        <div class="video-page-card-small">
          <a href="//www.bilibili.com/video/BV1next000001/?spm=1" title="接下来播放：量化推理实战">接下来播放：量化推理实战</a>
          <div class="upname">推理站</div>
        </div>
      </div>
      <div class="recommend-list-v1">
        <div class="video-page-card-small">
          <a href="//www.bilibili.com/video/BV1abc123456/?spm_id_from=333.788" title="CUDA 算子优化实战">CUDA 算子优化实战</a>
          <div class="upname">GPU实验室</div><div class="playinfo">8.4万</div>
        </div>
        <div class="bili-video-card">
          <a href="https://www.bilibili.com/video/BV1abc123456/?from=dup" title="CUDA 算子优化实战">CUDA 算子优化实战</a>
          <div class="bili-video-card__info--author">GPU实验室</div>
        </div>
        <div class="bili-video-card">
          <a href="/video/BV1xyz987654/" title="FlashAttention 源码逐行读">FlashAttention 源码逐行读</a>
          <div class="bili-video-card__info--author">推理优化站</div>
        </div>
      </div>
      <div id="__web_fetcher_shadow_flattened__" data-shadow-flattened="true">
        <section data-web-fetcher-shadow-flattened="true" data-shadow-host="bili-comments">
          <article data-shadow-component="bili-comment-thread">
            <div data-shadow-component="bili-comment">
              <div data-shadow-component="bili-comment-user-info">热心课代表</div>
              <p data-shadow-component="bili-rich-text">总结一下第 12 分钟的显存计算公式非常清晰，实测直接省了一半显存！</p>
            </div>
            <blockquote data-shadow-component="bili-reply">
              <p data-shadow-component="bili-rich-text">感谢课代表整理，已经复现成功。</p>
            </blockquote>
          </article>
        </section>
      </div>
    </body></html>`;

    const { content } = extractContent(html, 'https://www.bilibili.com/video/BV1NpSGzSENj/');
    assert.ok(content.includes('12.5万播放'), 'upload-time class must NOT be falsely stripped by ad- rules');
    assert.ok(content.includes('Transformer 显存优化'), 'desc-read-more class must NOT be falsely stripped');
    assert.ok(content.includes('合集目录') && content.includes('P2 核心原理'), 'video-pod-head-title must NOT be falsely stripped');
    assert.ok(content.includes('接下来播放：量化推理实战'), 'should merge .next-play recommendations');
    assert.ok(content.includes('FlashAttention 源码逐行读'), 'should support .bili-video-card recommendations');
    assert.equal((content.match(/BV1abc123456/g) || []).length, 1, 'should deduplicate identical recommendation BV');
    assert.equal((content.match(/Transformer 显存优化/g) || []).length, 1, 'bidirectional dedup should prevent repeating #v_desc inside .video-desc-container');
    assert.equal((content.match(/12\.5万播放/g) || []).length, 1, 'ancestor dedup should prevent repeating .video-info-detail inside #viewbox_report');
    assert.ok(content.indexOf('## 相关推荐视频') < content.indexOf('## 评论区'), 'recommendations should appear before comments so long comments do not truncate them');
    assert.ok(!content.includes('播放器内部噪音') && !content.includes('广告横幅'));
});

test('extractContent supports nested real-DOM structures for X, Xiaohongshu, Douyin, YouTube and Zhihu Zhuanlan with zero duplicate extraction', () => {
    // X: primaryColumn & main 包裹 article[data-testid="tweet"] -> 推文只能出现 1 次！
    const xHtml = `<html><head><title>X Post</title></head><body>
      <nav role="navigation">首页 探索</nav>
      <div data-testid="sidebarColumn">热门趋势 广告推荐</div>
      <main><div data-testid="primaryColumn">
        <article data-testid="tweet"><p>这是来自 X 的真实长推文内容，验证双向去重不会把外层 primaryColumn 和 main 重复输出两遍。</p></article>
      </div></main>
    </body></html>`;
    const xRes = extractContent(xHtml, 'https://x.com/tester/status/123456789');
    assert.equal((xRes.content.match(/真实长推文内容/g) || []).length, 1, 'X tweet must appear exactly once');
    assert.ok(!xRes.content.includes('热门趋势 广告推荐'));

    // 小红书: .note-content 包裹 #detail-title & #detail-desc -> 各自只能出现 1 次！
    const xhsHtml = `<html><head><title>小红书笔记</title></head><body>
      <div class="login-container">扫码登录弹窗</div>
      <div class="note-content">
        <div id="detail-title">周末徒步路线实测攻略</div>
        <div id="detail-desc">全程 12 公里爬升 600 米，补给点位于半山腰凉亭，建议早上八点前出发避开暴晒。</div>
      </div>
    </body></html>`;
    const xhsRes = extractContent(xhsHtml, 'https://www.xiaohongshu.com/explore/67890abcdef');
    assert.equal((xhsRes.content.match(/周末徒步路线实测攻略/g) || []).length, 1, 'XHS title must appear exactly once');
    assert.equal((xhsRes.content.match(/全程 12 公里爬升/g) || []).length, 1, 'XHS desc must appear exactly once');
    assert.ok(!xhsRes.content.includes('扫码登录弹窗'));

    // 抖音: main -> video-detail -> detail-video-info -> 只能出现 1 次！
    const dyHtml = `<html><head><title>抖音视频</title></head><body>
      <div data-e2e="douyin-navigation">导航栏</div>
      <main><div data-e2e="video-detail">
        <div data-e2e="detail-video-info"><h1>开源机器人实拍演示</h1><p>双臂抓取策略在桌面杂乱场景下实现了超过 94% 的零样本成功率。</p></div>
      </div></main>
    </body></html>`;
    const dyRes = extractContent(dyHtml, 'https://www.douyin.com/video/7456123456789');
    assert.equal((dyRes.content.match(/开源机器人实拍演示/g) || []).length, 1, 'Douyin detail must appear exactly once');
    assert.ok(!dyRes.content.includes('导航栏'));

    // 小红书: .note-item > .footer > a.title 卡片标题区 + 长封面 CDN URL 必须完整提取（绝不被 .footer 或 base64 正则误杀），而纯图无正文与 data: base64 垃圾必须拦截！
    const longCover = 'https://sns-webpic-qc.xhscdn.com/202612271008/' + 'summer'.repeat(22) + '/note-cover.webp';
    const xhsFeedHtml = `<html><head><title>小红书 - 发现</title></head><body>
      <header>全站顶栏噪音_TOP_CHROME</header>
      <div class="feeds-container">
        <section class="note-item"><a class="cover" href="/explore/67a111111111111111111111"><img src="${longCover}"></a><div class="footer"><a class="title" href="/explore/67a111111111111111111111"><span>北京秋日胡同咖啡馆实探清单与手冲豆推荐</span></a><a class="author" href="/user/1">咖啡爱好者</a></div></section>
        <section class="note-item"><a class="cover" href="/explore/67a222222222222222222222"><img src="${longCover}"></a><div class="footer"><a class="title" href="/explore/67a222222222222222222222"><span>轻量露营装备一周真实复盘与防潮垫对比</span></a><a class="author" href="/user/2">户外记录</a></div></section>
      </div>
      <footer>全站页脚噪音_SITE_FOOTER</footer>
    </body></html>`;
    const xhsFeedRes = extractContent(xhsFeedHtml, 'https://www.xiaohongshu.com/explore');
    assert.ok(xhsFeedRes.content.includes('北京秋日胡同咖啡馆实探清单与手冲豆推荐') && xhsFeedRes.content.includes('轻量露营装备一周真实复盘与防潮垫对比'), 'XHS .note-item > .footer titles + long CDN covers must survive preCleanDOM and base64/URL checks');
    assert.ok(!xhsFeedRes.content.includes('TOP_CHROME') && !xhsFeedRes.content.includes('SITE_FOOTER'), 'top-level site header/footer must still be stripped');
    assert.ok(!xhsFeedRes.content.includes('内容完整性分析'), 'XHS feed should succeed directly via platform selector without falling back');

    // X: 带超长头像/配图 URL 的推文流绝不可被 base64 正则误杀
    const xFeedHtml = `<html><head><title>主页 / X</title></head><body>
      <main><div data-testid="primaryColumn">
        <article data-testid="tweet"><a href="/alice/status/1001"><img src="https://pbs.twimg.com/media/${'abcdef1234'.repeat(18)}.jpg"></a><div data-testid="tweetText">发布新版本 7.6.0，全面修复登录与复杂页面抓取以及长图卡片流质量检测！</div></article>
      </div></main>
    </body></html>`;
    const xFeedRes = extractContent(xFeedHtml, 'https://x.com/home');
    assert.ok(xFeedRes.content.includes('全面修复登录与复杂页面抓取'), 'X media-heavy tweet timeline must succeed via platform selector');
    assert.ok(!xFeedRes.content.includes('内容完整性分析'), 'X timeline with valid tweets must NOT degrade to Readability/body fallback');

    // 反例：data: base64 内联垃圾 与 无正文纯图空壳 仍必须被平台质量检测拦截
    const dataBase64GarbageHtml = `<html><head><title>Base64 Junk</title></head><body>
      <main><div data-testid="primaryColumn"><article data-testid="tweet"><p>短标题</p><p>data:image/png;base64,${'QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo='.repeat(20)}</p></article></div></main>
    </body></html>`;
    const dataJunkRes = extractContent(dataBase64GarbageHtml, 'https://x.com/home');
    assert.ok(!dataJunkRes.content.includes('平台选择器提取成功'));

    const emptyCoverOnlyHtml = `<html><head><title>Empty Covers</title></head><body>
      <main><div class="feeds-container"><section class="note-item"><a href="/explore/67a333333333333333333333"><img src="${longCover}"></a></section></div></main>
    </body></html>`;
    const emptyCoverRes = extractContent(emptyCoverOnlyHtml, 'https://www.xiaohongshu.com/explore');
    assert.ok(emptyCoverRes.content.includes('内容完整性分析') || emptyCoverRes.content.length < 300, 'image-only shell without real note titles must NOT pass platform quality check');

    // 知乎专栏
    const zlHtml = `<html><head><title>知乎专栏技术文章</title></head><body>
      <div class="ColumnPageHeader">专栏顶栏</div>
      <div class="Post-Header"><h1>现代浏览器渲染管线详解</h1></div>
      <div class="Post-RichTextContainer"><p>本文从解析 HTML、构建 DOM/CSSOM、合成层切分到 GPU 光栅化完整拆解现代浏览器的帧调度机制，帮助定位复杂页面重排瓶颈。</p></div>
    </body></html>`;
    const zlRes = extractContent(zlHtml, 'https://zhuanlan.zhihu.com/p/12345678');
    assert.ok(zlRes.content.includes('现代浏览器渲染管线详解') && zlRes.content.includes('GPU 光栅化'));
    assert.ok(!zlRes.content.includes('专栏顶栏'));
});

test('detectPrimaryContentIframes avoids nested-chrome double subtraction, preserves article headers, and returns structured id-only descriptors', async () => {
    const runInJsdom = async (html, rectMap) => {
        const { JSDOM } = await import('jsdom');
        const dom = new JSDOM(html, { url: 'https://example.com/' });
        const { window } = dom;
        Object.defineProperty(window.HTMLElement.prototype, 'innerText', {
            configurable: true,
            get() { return this.textContent || ''; },
        });
        for (const iframe of Array.from(window.document.querySelectorAll('iframe'))) {
            const key = iframe.id || iframe.name;
            const rect = rectMap[key] || { width: 0, height: 0 };
            iframe.getBoundingClientRect = () => ({ width: rect.width, height: rect.height, top: 0, left: 0, right: rect.width, bottom: rect.height, x: 0, y: 0, toJSON: () => ({}) });
        }
        const fakePage = {
            evaluate: async (fn) => {
                const origDoc = globalThis.document;
                const origWin = globalThis.window;
                const origPerf = globalThis.performance;
                globalThis.document = window.document;
                globalThis.window = window;
                globalThis.performance = { timeOrigin: 12345 };
                try {
                    return fn();
                } finally {
                    globalThis.document = origDoc;
                    globalThis.window = origWin;
                    globalThis.performance = origPerf;
                }
            },
        };
        try {
            return await detectPrimaryContentIframes(fakePage);
        } finally {
            window.close();
        }
    };

    // Case 1: <header><nav> 嵌套导航 + <article><header>文章正文标题</header> + 可见嵌入地图 iframe -> 不可误算 <300 而吞掉主文！
    const nestedChromeRich = await runInJsdom(
        `<body>
          <header><nav>${'导航菜单项 '.repeat(60)}</nav></header>
          <article><header>${'文章头部摘要说明 '.repeat(25)}</header><p>${'真实业务正文内容段落。'.repeat(18)}</p></article>
          <iframe name="embedMap" src="https://maps.example.com/v1"></iframe>
        </body>`,
        { embedMap: { width: 600, height: 400 } },
    );
    assert.deepEqual(nestedChromeRich.frames, [], 'nested <header><nav> must not double-subtract and cause main doc hijacking');
    assert.ok(nestedChromeRich.mainVisibleTextLength >= 300);

    // Case 2: 主文档空壳 + 仅 id 无 name 的大面积主内容 iframe -> 必须返回结构化 { id } 描述符
    const idOnlyShell = await runInJsdom(
        `<body><header>外壳标题</header><iframe id="mainOnlyFrame" src="https://app.example.com/inner"></iframe></body>`,
        { mainOnlyFrame: { width: 1100, height: 760 } },
    );
    assert.deepEqual(idOnlyShell.names, ['mainOnlyFrame']);
    assert.deepEqual(idOnlyShell.frames, [{ id: 'mainOnlyFrame' }]);
});

test('capturePageHtmlWithShadowDom executes real DOM attachShadow with slots, 15-level nested replies, char-cap enforcement, and $-token/script-body safety', async () => {
    const { JSDOM } = await import('jsdom');
    const dom = new JSDOM(
        `<!doctype html><html><head><title>Real Shadow</title><script>var tpl = "</body>";</script></head><body><div id="root"></div></body></html>`,
        { url: 'https://www.bilibili.com/video/BV1test/' },
    );
    const { window } = dom;
    const { document } = window;
    const root = document.getElementById('root');

    // 1. 构建带 <slot> + 嵌套子 Shadow Host 的组件，验证绝对不重复输出
    const cardHost = document.createElement('x-card');
    const slottedChild = document.createElement('span');
    slottedChild.textContent = '唯一槽位投影文本_UNIQUE_SLOT_TOKEN';
    cardHost.appendChild(slottedChild);

    const nestedHost = document.createElement('x-inner-badge');
    const nestedShadow = nestedHost.attachShadow({ mode: 'open' });
    nestedShadow.innerHTML = '<p>嵌套徽章正文_UNIQUE_NESTED_BADGE</p>';
    cardHost.appendChild(nestedHost);

    const cardShadow = cardHost.attachShadow({ mode: 'open' });
    cardShadow.innerHTML = '<div><h3>卡片头</h3><slot></slot></div>';
    root.appendChild(cardHost);

    // 2. 构建 15 层深嵌套 B 站二级回复 + 含 $& / $$ / $` 特殊字符的公式文本
    const biliComments = document.createElement('bili-comments');
    const biliShadow = biliComments.attachShadow({ mode: 'open' });
    let cur = biliShadow;
    const tagChain = [
        'div', 'div', 'bili-comment-thread-renderer', 'div', 'bili-comment-replies-renderer',
        'div', 'div', 'bili-comment-reply-renderer', 'div', 'div',
        'bili-rich-text', 'p', 'span', 'span', 'span',
    ];
    for (const tag of tagChain) {
        const el = document.createElement(tag);
        cur.appendChild(el);
        cur = el;
    }
    cur.textContent = '十五层二级回复完整保留_DEEP15_公式 $$E=mc^2$$ $& $` 安全测试';
    root.appendChild(biliComments);

    const runCapture = async (opts) => {
        const fakeRealDomPage = {
            evaluate: async (fn, arg) => {
                const origDoc = globalThis.document;
                const origWin = globalThis.window;
                const origNode = globalThis.Node;
                globalThis.document = window.document;
                globalThis.window = window;
                globalThis.Node = window.Node;
                try {
                    return fn(arg);
                } finally {
                    globalThis.document = origDoc;
                    globalThis.window = origWin;
                    globalThis.Node = origNode;
                }
            },
            content: async () => dom.serialize(),
        };
        return capturePageHtmlWithShadowDom(fakeRealDomPage, opts);
    };

    try {
        const res = await runCapture();
        assert.equal(res.shadowFlattened, true);
        // 核验活 DOM 未被修改
        assert.equal(document.getElementById('__web_fetcher_shadow_flattened__'), null, 'must never mutate live DOM');
        // 核验注入段本身：slot 投影文本与嵌套子 Shadow Host 在注入段内严格只出现 1 次
        const injectedIdx = res.html.indexOf('id="__web_fetcher_shadow_flattened__"');
        assert.ok(injectedIdx > res.html.indexOf('</script>'), 'shadow HTML must be injected before final </body>, NEVER inside <script> literal "</body>"');
        const injectedSegment = res.html.slice(injectedIdx);
        assert.equal((injectedSegment.match(/UNIQUE_SLOT_TOKEN/g) || []).length, 1, 'slotted light DOM must appear exactly once in flattened output');
        assert.equal((injectedSegment.match(/UNIQUE_NESTED_BADGE/g) || []).length, 1, 'nested shadow host must appear exactly once');
        assert.ok(injectedSegment.includes('DEEP15'), '15-level nested Bilibili secondary reply must NOT be truncated');
        assert.ok(injectedSegment.includes('$$E=mc^2$$ $&amp; $`'), 'special $-tokens must survive verbatim without String.replace corruption');

        // 3. 反例：单个 5000 字巨文本必须严格遵守 maxShadowChars=240 硬上限，不可冲破
        const giantHost = document.createElement('x-giant');
        const giantShadow = giantHost.attachShadow({ mode: 'open' });
        const giantP = document.createElement('p');
        giantP.textContent = '巨'.repeat(5000);
        giantShadow.appendChild(giantP);
        root.innerHTML = '';
        root.appendChild(giantHost);

        const capped = await runCapture({ maxShadowChars: 240 });
        assert.equal(capped.shadowFlattened, true);
        const capIdx = capped.html.indexOf('id="__web_fetcher_shadow_flattened__"');
        const capSegment = capped.html.slice(capIdx);
        const giantCount = (capSegment.match(/巨/g) || []).length;
        assert.ok(giantCount > 0 && giantCount <= 240, `single giant text node must be capped <= 240 chars, got ${giantCount}`);
    } finally {
        window.close();
    }
});

test('capturePageHtmlWithShadowDom + extractContent preserves primary article over comments, deduplicates only displayed slotted nodes, blocks hidden ancestors, and keeps genuine user duplicates', async () => {
    const { JSDOM } = await import('jsdom');
    const countToken = (text, token) => text.split(token).length - 1;

    const runScenario = async (mode, extraSetup) => {
        const url = mode === 'bili'
            ? 'https://www.bilibili.com/video/BV1sample00/'
            : 'https://city.example.test/bridge-article';
        const intro = '主正文段落标记MAINPARA671 河岸旧桥与轮渡时刻表的实地踏勘记录，记录了石栏上的水位刻度与周边步行路线。'.repeat(mode === 'article' ? 8 : 2);
        const dupQuote = '用户故意重复引用的真实段落USERDUP777。';
        const dom = new JSDOM(`<!doctype html><html><head><title>桥边踏勘</title></head><body>
          <main><article>
            <h1 id="viewbox_report">渡口两座旧桥</h1>
            <p id="v_desc">${intro}</p>
            <p>${dupQuote}</p>
            <p>${dupQuote}</p>
            <div id="comment"><bili-comments><p>SLOTTOKEN842 读者补充：老渡口搬到了下游。</p><p>${dupQuote}</p></bili-comments></div>
          </article></main>
          <section hidden><x-hidden-attr></x-hidden-attr></section>
          <div style="display:none"><x-hidden-css></x-hidden-css></div>
          <div aria-hidden="true"><x-hidden-aria></x-hidden-aria></div>
        </body></html>`, { url });
        const { window } = dom;
        const { document } = window;
        try {
            const comments = document.querySelector('bili-comments').attachShadow({ mode: 'open' });
            comments.innerHTML = '<section><h3>评论</h3><slot></slot><bili-comment-thread-renderer><bili-rich-text>FRONTTOKEN265 夜里石栏边新装了矮路灯。</bili-rich-text><bili-comment-reply-renderer>REPLYTOKEN723 白天也能对照水位线。</bili-comment-reply-renderer></bili-comment-thread-renderer><p hidden>INNERHIDDEN361</p></section>';
            document.querySelector('x-hidden-attr').attachShadow({ mode: 'open' }).innerHTML = '<p>HIDDENATTR901 不可见隐藏组件</p>';
            document.querySelector('x-hidden-css').attachShadow({ mode: 'open' }).innerHTML = '<p>HIDDENCSS902 不可见样式组件</p>';
            document.querySelector('x-hidden-aria').attachShadow({ mode: 'open' }).innerHTML = '<p>HIDDENARIA903 不可见读屏隐藏组件</p>';
            if (extraSetup) extraSetup(document, comments);

            const page = {
                content: async () => dom.serialize(),
                evaluate: async (fn, arg) => {
                    const orig = { document: globalThis.document, window: globalThis.window, Node: globalThis.Node };
                    Object.assign(globalThis, { document, window, Node: window.Node });
                    try {
                        return fn(arg);
                    } finally {
                        globalThis.document = orig.document;
                        globalThis.window = orig.window;
                        globalThis.Node = orig.Node;
                    }
                },
            };
            const captured = await capturePageHtmlWithShadowDom(page);
            const extracted = extractContent(captured.html, url).content;
            assert.equal(document.getElementById('__web_fetcher_shadow_flattened__'), null, 'live DOM must remain untouched');
            return { captured: captured.html, extracted };
        } finally {
            window.close();
        }
    };

    // 1. 短正文 / 长正文 / 动态展开回复：主正文绝不被 Shadow 评论区替换，slot 仅 1 份，隐藏祖先 0 泄露，用户真实重复段落全部保留！
    for (const mode of ['compact', 'article']) {
        const expectedIntroCount = mode === 'article' ? 8 : 2;
        const { extracted } = await runScenario(mode, (_doc, comments) => {
            const p = _doc.createElement('p');
            p.textContent = 'CLICKEXPAND914 点击展开后新增的较长补充评论，不能反超原正文。';
            comments.querySelector('section').appendChild(p);
        });
        assert.equal(countToken(extracted, 'MAINPARA671'), expectedIntroCount, `${mode}: primary article paragraphs must stay intact after shadow expansion`);
        assert.equal(countToken(extracted, 'SLOTTOKEN842'), 1, `${mode}: slotted light DOM must appear exactly once`);
        assert.equal(countToken(extracted, 'FRONTTOKEN265'), 1, `${mode}: shadow comment must appear once`);
        assert.equal(countToken(extracted, 'REPLYTOKEN723'), 1, `${mode}: shadow reply must appear once`);
        assert.equal(countToken(extracted, 'CLICKEXPAND914'), 1, `${mode}: dynamically expanded shadow reply must appear once`);
        assert.equal(countToken(extracted, 'INNERHIDDEN361'), 0, `${mode}: hidden node inside shadow must not leak`);
        assert.equal(countToken(extracted, 'HIDDENATTR901'), 0, `${mode}: shadow host under [hidden] ancestor must not leak`);
        assert.equal(countToken(extracted, 'HIDDENCSS902'), 0, `${mode}: shadow host under display:none ancestor must not leak`);
        assert.equal(countToken(extracted, 'HIDDENARIA903'), 0, `${mode}: shadow host under aria-hidden ancestor must not leak`);
        assert.equal(countToken(extracted, 'USERDUP777'), 3, `${mode}: genuine repeated user paragraphs (2 in body + 1 in slotted comment) must NOT be falsely deduplicated`);
        assert.ok(extracted.indexOf('MAINPARA671') < extracted.indexOf('FRONTTOKEN265'), `${mode}: primary article must precede supplementary shadow content`);
    }

    // 2. B 站专用选择器：正文在、slot 严格只出现 1 份（不会被 section[data-shadow-host] 与 #comment 重复提取）
    const bili = await runScenario('bili');
    assert.equal(countToken(bili.extracted, 'MAINPARA671'), 2);
    assert.equal(countToken(bili.extracted, 'SLOTTOKEN842'), 1, 'bili: slotted light DOM must appear exactly once');
    assert.equal(countToken(bili.extracted, 'FRONTTOKEN265'), 1);
    assert.equal(countToken(bili.extracted, 'REPLYTOKEN723'), 1);
    assert.equal(countToken(bili.extracted, 'HIDDENATTR901'), 0);
});
