//（2026-12-19 01:40）看板 P1：身份/五层配置纯函数单测（node --import tsx --test tests/board-config.test.mjs）
import test from "node:test";
import assert from "node:assert/strict";
import {
  normalizeMac,
  normalizeMacList,
  hashMacList,
  normalizeBoardPairingCode,
  hashBoardPairingCode,
  formatBoardPairingCode,
  generateBoardPairingCode,
  generateBoardDeviceToken,
  hashBoardDeviceToken,
  FixedWindowLimiter,
  isBoardDeviceOnline,
} from "../util/board_identity.ts";
import {
  BOARD_CONFIG_DEFAULTS,
  allBoardConfigPaths,
  validateBoardConfigLayer,
  validateEffectiveBoardConfig,
  validateLockedKeys,
  normalizeLockedKeys,
  fillLockedValues,
  mergeBoardConfig,
  boardConfigHash,
  stableStringify,
  isSafeGradient,
} from "../util/board_config.ts";

test("MAC 规整：接受多种写法，拒绝非法输入", () => {
  assert.equal(normalizeMac("AA:BB:CC:DD:EE:FF"), "AA:BB:CC:DD:EE:FF");
  assert.equal(normalizeMac("aa-bb-cc-dd-ee-ff"), "AA:BB:CC:DD:EE:FF");
  assert.equal(normalizeMac("aabbccddeeff"), "AA:BB:CC:DD:EE:FF");
  assert.equal(normalizeMac(" AA:BB:CC:DD:EE:FF "), "AA:BB:CC:DD:EE:FF");
  assert.equal(normalizeMac("not-a-mac"), null);
  assert.equal(normalizeMac("zz:bb:cc:dd:ee:ff"), null);
  assert.equal(normalizeMac(""), null);
  assert.equal(normalizeMac(null), null);
  assert.equal(normalizeMac("00:00:00:00:00:00"), null);
  assert.equal(normalizeMac(12345), null);
});

test("MAC 列表：去重、保序、最多 8 个", () => {
  assert.deepEqual(normalizeMacList(["BB:BB:BB:BB:BB:BB", "aa:aa:aa:aa:aa:aa", "AA-BB-CC-DD-EE-FF"]), [
    "BB:BB:BB:BB:BB:BB",
    "AA:AA:AA:AA:AA:AA",
    "AA:BB:CC:DD:EE:FF",
  ]);
  assert.deepEqual(normalizeMacList("nope"), []);
  assert.deepEqual(normalizeMacList(null), []);
  const many = [];
  for (let i = 0; i < 20; i++) many.push(`aa:bb:cc:dd:ee:${i.toString(16).padStart(2, "0")}`);
  assert.equal(normalizeMacList(many).length, 8);
  // 相同的列表无论顺序，哈希一致
  const a = ["AA:BB:CC:DD:EE:FF", "11:22:33:44:55:66"];
  const b = ["11-22-33-44-55-66", "aabbccddeeff"];
  const ha = hashMacList(normalizeMacList(a));
  const hb = hashMacList(normalizeMacList(b));
  assert.equal(ha.length, 2);
  assert.equal(ha[0], hb[1]); // 同一 MAC 不管顺序和写法，哈希相同
  assert.equal(ha[1], hb[0]);
  assert.notEqual(ha[0], "AA:BB:CC:DD:EE:FF"); // 落库/下发只出现哈希
});

test("配对码：生成格式、规整、哈希", () => {
  const code = generateBoardPairingCode();
  assert.match(code, /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
  const normalized = normalizeBoardPairingCode(code);
  assert.equal(normalized.length, 8);
  assert.equal(normalized, code.replace("-", ""));
  assert.equal(formatBoardPairingCode(normalized), code);
  assert.equal(normalizeBoardPairingCode("abcd-efgh"), "ABCDEFGH");
  assert.equal(normalizeBoardPairingCode("o0i1"), null); // 字母表不含 0/O/1/I
  assert.equal(normalizeBoardPairingCode("ABC"), null);
  assert.equal(normalizeBoardPairingCode("ABCD-EFGHJ"), null);
  assert.equal(normalizeBoardPairingCode(undefined), null);
  assert.equal(hashBoardPairingCode("ABCDEFGH"), hashBoardPairingCode("ABCDEFGH"));
  assert.notEqual(hashBoardPairingCode("ABCDEFGH"), hashBoardPairingCode("ABCDEFGJ"));
});

test("设备令牌：不可猜测且哈希稳定", () => {
  const t1 = generateBoardDeviceToken();
  const t2 = generateBoardDeviceToken();
  assert.ok(t1.length >= 40);
  assert.notEqual(t1, t2);
  assert.equal(hashBoardDeviceToken(t1), hashBoardDeviceToken(t1));
  assert.equal(hashBoardDeviceToken(t1).length, 64);
});

test("限流器：固定窗口内记满即拒，窗口过后恢复", () => {
  const lim = new FixedWindowLimiter(1000);
  const t0 = 1_000_000;
  const hit = (k, t) => {
    if (lim.isLimited(k, 3, t)) return false;
    lim.record(k, t);
    return true;
  };
  assert.equal(hit("k", t0), true);
  assert.equal(hit("k", t0 + 1), true);
  assert.equal(hit("k", t0 + 2), true);
  assert.equal(hit("k", t0 + 3), false);
  assert.equal(lim.isLimited("other", t0 + 3, 3), false);
  assert.equal(hit("other", t0 + 3), true);
  assert.equal(hit("k", t0 + 1001), true);
  assert.equal(lim.peek("k", t0 + 1002), 1);
});

test("在线判定：35 秒超时", () => {
  const now = 1_700_000_000_000;
  assert.equal(isBoardDeviceOnline({ lastSeen: new Date(now - 1000) }, now), true);
  assert.equal(isBoardDeviceOnline({ lastSeen: new Date(now - 36_000) }, now), false);
  assert.equal(isBoardDeviceOnline({ disabled: true, lastSeen: new Date(now) }, now), false);
  assert.equal(isBoardDeviceOnline({ revoked: true, lastSeen: new Date(now) }, now), false);
  assert.equal(isBoardDeviceOnline({}, now), false);
  assert.equal(isBoardDeviceOnline(null, now), false);
});

test("默认配置本身可通过完整校验", () => {
  assert.deepEqual(validateEffectiveBoardConfig(BOARD_CONFIG_DEFAULTS), []);
  const paths = allBoardConfigPaths();
  assert.equal(paths.length, 16 + 4 + 3);
  assert.ok(paths.includes("layout.clock"));
  assert.ok(paths.includes("presentation.volume"));
});

test("层校验：合法子集通过，非法值逐条报错", () => {
  assert.deepEqual(validateBoardConfigLayer({}), []);
  assert.deepEqual(validateBoardConfigLayer({ theme: "dark", showClock: false, scale: 120, layout: { clock: { x: 10, y: 20 } }, presentation: { sound: false, volume: 0.3 } }), []);
  assert.deepEqual(validateBoardConfigLayer({ bgType: "gradient", bgValue: "linear-gradient(135deg, #111, #222)" }), []);
  assert.deepEqual(validateBoardConfigLayer({ bgType: "image", bgValue: "/api/v1/board/assets/abc123" }), []);
  assert.deepEqual(validateBoardConfigLayer({ bgType: "image", bgValue: "https://example.com/a.jpg" }), []);

  // 未知键
  assert.ok(validateBoardConfigLayer({ nope: 1 }).some((e) => e.includes("未知配置字段")));
  // 类型
  assert.ok(validateBoardConfigLayer({ showClock: "yes" }).length > 0);
  assert.ok(validateBoardConfigLayer({ warningSpeed: 1 }).length > 0);
  assert.ok(validateBoardConfigLayer({ warningSpeed: 4.5 }).length > 0);
  assert.ok(validateBoardConfigLayer({ scale: 10 }).length > 0);
  assert.ok(validateBoardConfigLayer({ theme: "blue" }).length > 0);
  assert.ok(validateBoardConfigLayer({ textShadow: "fancy" }).length > 0);
  assert.ok(validateBoardConfigLayer({ termStart: "2026-02-30" }).length > 0);
  assert.deepEqual(validateBoardConfigLayer({ termStart: "2026-09-01" }), []);
  assert.ok(validateBoardConfigLayer({ weatherLocation: "abc" }).length > 0);
  assert.ok(validateBoardConfigLayer({ notice: "x".repeat(4001) }).length > 0);
  // bg 成对
  assert.ok(validateBoardConfigLayer({ bgType: "image" }).some((e) => e.includes("成对")));
  assert.ok(validateBoardConfigLayer({ bgValue: "linear-gradient(#111,#222)" }).some((e) => e.includes("成对")));
  // 渐变注入 / data: / 非法 URL
  assert.ok(validateBoardConfigLayer({ bgType: "gradient", bgValue: "url(https://evil/x)" }).length > 0);
  assert.ok(validateBoardConfigLayer({ bgType: "gradient", bgValue: "linear-gradient(#fff,#000); background:url(x)" }).length > 0);
  assert.ok(validateBoardConfigLayer({ bgType: "image", bgValue: "data:image/png;base64,AAAA" }).length > 0);
  assert.ok(validateBoardConfigLayer({ bgType: "image", bgValue: "javascript:alert(1)" }).length > 0);
  assert.ok(validateBoardConfigLayer({ bgType: "image", bgValue: "https://evil/x.jpg\" onerror=\"x" }).length > 0);
  assert.ok(validateBoardConfigLayer({ bgType: "image", bgValue: "/api/v1/board/assets/../../etc/passwd" }).length > 0);
  // layout
  assert.ok(validateBoardConfigLayer({ layout: { clock: { x: 120, y: 0 } } }).length > 0);
  assert.ok(validateBoardConfigLayer({ layout: { clock: { x: 10 } } }).some((e) => e.includes("x 与 y")));
  assert.ok(validateBoardConfigLayer({ layout: { unknown: { x: 1, y: 1 } } }).some((e) => e.includes("不支持子键")));
  assert.ok(validateBoardConfigLayer({ layout: { clock: { x: 1, y: 1, z: 2 } } }).some((e) => e.includes("只接受")));
  // presentation
  assert.ok(validateBoardConfigLayer({ presentation: { volume: 2 } }).length > 0);
  assert.ok(validateBoardConfigLayer({ presentation: { speak: "yes" } }).length > 0);
  assert.ok(validateBoardConfigLayer({ presentation: { extra: 1 } }).length > 0);
  assert.ok(validateBoardConfigLayer("not-an-object").length > 0);
});

test("isSafeGradient 白名单", () => {
  assert.equal(isSafeGradient("linear-gradient(135deg, #fff 0%, rgba(0,0,0,.4) 100%)"), true);
  assert.equal(isSafeGradient("repeating-linear-gradient(45deg,#fff,#000 10px)"), true);
  assert.equal(isSafeGradient("radial-gradient(circle at 50% 50%, #123456, #654321)"), true);
  assert.equal(isSafeGradient("linear-gradient(#fff,#000);color:red"), false);
  assert.equal(isSafeGradient("url(http://x)"), false);
  assert.equal(isSafeGradient("conic-gradient(red, blue)"), true);
  assert.equal(isSafeGradient("linear-gradient(" + "a".repeat(300) + ")"), false);
});

test("lockedKeys 校验与规整", () => {
  assert.deepEqual(validateLockedKeys(undefined), []);
  assert.deepEqual(validateLockedKeys(["theme", "layout.clock"]), []);
  assert.ok(validateLockedKeys(["nope"]).length > 0);
  assert.ok(validateLockedKeys("theme").length > 0);
  assert.ok(validateLockedKeys(["bgType"]).some((e) => e.includes("一起锁定")));
  assert.deepEqual(validateLockedKeys(["bgType", "bgValue"]), []);
  assert.deepEqual(normalizeLockedKeys(["theme", "theme", "bgValue", "nope"]), ["bgType", "bgValue", "theme"]);
});

test("五层合并：default < school < account < class < device，逐键 sources", () => {
  const merged = mergeBoardConfig({
    school: { theme: "dark", scale: 110 },
    account: { showClock: false, scale: 115 },
    class: { showClock: true, notice: "班级公告" },
    device: { notice: "设备公告", layout: { clock: { x: 1, y: 2 } } },
  });
  assert.equal(merged.values.theme, "dark");
  assert.equal(merged.values.scale, 115);
  assert.equal(merged.values.showClock, true);
  assert.equal(merged.values.notice, "设备公告");
  assert.equal(merged.values.layout.clock.x, 1);
  assert.deepEqual(merged.sources.theme, "school");
  assert.equal(merged.sources.scale, "account");
  assert.equal(merged.sources.showClock, "class");
  assert.equal(merged.sources.notice, "device");
  assert.equal(merged.sources["layout.clock"], "device");
  assert.equal(merged.sources.termStart, "default");
  assert.equal(merged.sources["layout.subject"], "default");
  // 未改动的 defaults 不被污染
  assert.equal(BOARD_CONFIG_DEFAULTS.theme, "light");
  // layout 子键合并：只给 clock 时其它保持默认
  assert.deepEqual(merged.values.layout.subject, { x: 50, y: 58 });
});

test("背景成对合并：高层整对覆盖，不会半覆盖", () => {
  const merged = mergeBoardConfig({
    school: { bgType: "gradient", bgValue: "linear-gradient(#111,#222)" },
    class: { bgType: "image", bgValue: "/api/v1/board/assets/abc" },
    device: { showClock: false }, // 设备层没动背景 → 保留班级层
  });
  assert.equal(merged.values.bgType, "image");
  assert.equal(merged.values.bgValue, "/api/v1/board/assets/abc");
  assert.equal(merged.sources.bgValue, "class");
});

test("学校锁定：低层与设备层都不能覆盖，sources 指向 school", () => {
  const merged = mergeBoardConfig({
    school: { theme: "dark", scale: 110, notice: "学校统一公告" },
    account: { theme: "light", notice: "账号公告" },
    class: { theme: "light", notice: "班级公告", showClock: false },
    device: { theme: "light", notice: "设备公告" },
    lockedKeys: ["theme", "notice"],
  });
  assert.equal(merged.values.theme, "dark");
  assert.equal(merged.values.notice, "学校统一公告");
  assert.equal(merged.sources.theme, "school");
  assert.equal(merged.sources.notice, "school");
  assert.equal(merged.values.showClock, false); // 未锁定的照常继承
  assert.deepEqual(merged.lockedKeys, ["notice", "theme"]);
});

test("锁定但学校层缺值时回退默认值，且 sources 标 school", () => {
  const merged = mergeBoardConfig({
    school: { theme: "dark" },
    class: { scale: 150, showClock: false },
    lockedKeys: ["scale", "layout.clock"],
  });
  assert.equal(merged.values.scale, 100);
  assert.equal(merged.sources.scale, "school");
  assert.deepEqual(merged.values.layout.clock, BOARD_CONFIG_DEFAULTS.layout.clock);
  assert.equal(merged.values.showClock, false);
});

test("fillLockedValues：学校层缺的锁定字段用当前生效值补上", () => {
  const out = fillLockedValues(
    { theme: "dark" },
    ["theme", "scale", "layout.clock", "presentation.sound", "bgType", "bgValue"],
    (path) => {
      if (path === "scale") return 130;
      if (path === "bgType") return "image";
      if (path === "bgValue") return "/api/v1/board/assets/abc";
      if (path === "presentation.sound") return false;
      return undefined;
    },
  );
  assert.equal(out.theme, "dark");
  assert.equal(out.scale, 130);
  assert.deepEqual(out.layout.clock, BOARD_CONFIG_DEFAULTS.layout.clock);
  assert.equal(out.presentation.sound, false);
  assert.equal(out.bgType, "image");
  assert.equal(out.bgValue, "/api/v1/board/assets/abc");
  assert.deepEqual(validateBoardConfigLayer(out), []);
});

test("stableStringify 与 boardConfigHash 与键序无关", () => {
  assert.equal(stableStringify({ b: 1, a: { y: 2, x: 1 } }), '{"a":{"x":1,"y":2},"b":1}');
  assert.equal(stableStringify([1, { b: 2, a: 1 }]), '[1,{"a":1,"b":2}]');
  const h1 = boardConfigHash({ ...BOARD_CONFIG_DEFAULTS, theme: "dark" });
  const reversed = Object.fromEntries(Object.entries({ ...BOARD_CONFIG_DEFAULTS, theme: "dark" }).reverse());
  const h2 = boardConfigHash(reversed);
  assert.equal(h1, h2);
  assert.equal(h1.length, 16);
  assert.notEqual(h1, boardConfigHash(BOARD_CONFIG_DEFAULTS));
});

