// 回帖遇到「未关注本吧无法回复」时的自动关注判据（纯函数，2026-12-25）
//
// 为什么只认「关注/会员身份门槛」而排除「等级门槛」：
//   - 703：贴吧标准错误码「仅本吧会员才能发贴/回复」——会员就是关注者，关注后可解。
//   - 若文案写「等级达到 X 级才能回复 / 等级限制」，关注后等级仍是 1 级，关注只是白加一个公开关注、
//     重试也必失败 → 判为 false，不去关注。
// 判据不碰任何网络与文件，便于单测穷举正反例。

/**
 * 判断错误是否属于「需要关注本吧（本吧会员）才能回复/发帖」。
 * @param {Error|string} err
 */
export function isFollowRequiredError(err) {
  const code = Number(err && typeof err === 'object' ? err.code : NaN);
  const msg = String(err && typeof err === 'object' ? (err.message || '') : (err || ''));
  // 等级限制优先排除（即便同一句话里提到会员/关注，等级不够也不是点个关注能解决的）
  if (/等级.{0,12}(限制|才能|方可|才可|不足|不够)|达到\s*\d+\s*级|至少\s*\d+\s*级|\d+\s*级.{0,6}以上.{0,6}(回复|发贴|发帖)/.test(msg)) {
    return false;
  }
  if (code === 703) return true;
  return /未关注|尚未关注|关注后.{0,10}(回复|发贴|发帖)|关注本吧后|仅.{0,8}会员.{0,8}(回复|发贴|发帖)|本吧会员才能/.test(msg);
}

/** 判断「重复关注已关注的吧」错误（关注接口幂等时视为成功，不再重发关注）。 */
export function isAlreadyFollowedError(err) {
  const code = Number(err && typeof err === 'object' ? err.code : NaN);
  const msg = String(err && typeof err === 'object' ? (err.message || '') : (err || ''));
  if (code === 221) return true;
  return /你已?\s*(like|关注).{0,8}本吧|已关注过?本吧|已经关注.{0,4}(了吧|本吧)|重复关注/.test(msg);
}

/** 统计今天因「回帖自动关注」成功过的吧次数（按 account-actions.json 的 auto:true 标记）。 */
export function countTodayAutoFollows(entries, now = Date.now()) {
  const d = new Date(now);
  const dayStart = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  return (Array.isArray(entries) ? entries : []).filter(
    (x) => x && x.ok !== false && x.kind === 'forum_follow' && x.auto === true && Number(x.ts) >= dayStart,
  ).length;
}
