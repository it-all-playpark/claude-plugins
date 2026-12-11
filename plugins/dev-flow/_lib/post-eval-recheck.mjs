// post-eval-recheck: 判定の後に入った変更（pr-iterate fix）を run 内で確かめ直すための
// 純関数群。I/O なし、非決定性なし。
//
// - recheckTargets: 後から変更が入った run で、LLM 判断で解消済みの台帳 item を全件再検証対象にする
// - planRecheck: evaluator の recheck_resolutions を「再確認（evidence 差し替え）/ 取り下げ（reopen）」に振り分ける
//
// INLINE COPY POLICY: workflow から参照される最上位宣言だけが tools/sync-inlines.mjs --write で inline 生成される。
// 直接 workflow 側を編集しない。一致は _lib/workflow-inlines.sync.test.mjs が検証する。

// recheck_resolutions[].resolution の closed enum。resolved 以外（enum 外を含む）は解消根拠を取り下げる側に倒す。
export const RECHECK_RESOLUTIONS = ['resolved', 'unresolved'];

// テストファイル判定。tests/ 配下・__tests__/ 配下・*.test.* / *.spec.* / *_test.* / *.bats。
const TEST_FILE_RES = [
  /(^|\/)(tests?|__tests__|spec)\//i,
  /\.(test|spec)\.[^/]+$/i,
  /_test\.[^/]+$/i,
  /\.bats$/i,
];

export function isTestFilePath(p) {
  return typeof p === 'string' && p.length > 0 && TEST_FILE_RES.some((re) => re.test(p));
}

// 再検証の候補になる台帳 item: LLM 判断（evaluator の critical_resolutions / concern_resolutions）で
// checked になったもの。決定論で checked になった item（seed の SEC / TESTSURF、red→green 実証の AC）は
// Merge tier の danger-grep 再判定・テスト再実行が最終 tree で確かめ直すので対象外。AC item は Final AC reconcile が、
// ESCALATE は人間が判断するので対象外。
export function isRecheckCandidate(it) {
  return !!it && it.checked === true
    && (it.source === 'evaluator' || it.source === 'concern')
    && it.dimension !== 'environment'
    && it.escalate !== true
    && !(it.check && it.check.kind === 'deterministic');
}

// 後から変更されたファイル（touchedFiles）がある run では、解消済み item の候補を全件返す。
// 後の変更が解消根拠に関わるかは意味の判定なので、本文・evidence とファイル名の一致では絞らない
// （evidence にファイル名を書かずに解消された item が再検証から漏れる）。touchedFiles は evaluator への判断材料として
// 呼び出し側が prompt に渡す。件数で切らない（切った分が黙って再検証から漏れる）。
export function recheckTargets(ledger, touchedFiles) {
  const paths = (Array.isArray(touchedFiles) ? touchedFiles : []).filter((p) => typeof p === 'string' && p.length > 0);
  if (paths.length === 0 || !ledger || !Array.isArray(ledger.items)) return [];
  return ledger.items.filter(isRecheckCandidate);
}

// evaluator の recheck_resolutions を対象ごとに振り分ける。
//   resolved + 非空 evidence → reconfirm（evidence を再検証の結果で置き換えて checked を保つ）
//   それ以外（unresolved / evidence 欠落 / 未返却 / enum 外 / resolutions 自体が null）→ reopen
//   （後の変更で根拠が崩れたか確かめられていない解消根拠を、終端サマリの「解消済み」に残さない）
// 対象外 id・重複 id（2 件目以降）は無視する。where は evidence の接頭辞（どの tree で確かめたか）。
export function planRecheck(targets, resolutions, where) {
  const byId = new Map();
  for (const r of Array.isArray(resolutions) ? resolutions : []) {
    if (!r || typeof r !== 'object' || typeof r.id !== 'string' || byId.has(r.id)) continue;
    byId.set(r.id, r);
  }
  const reconfirm = [];
  const reopen = [];
  for (const it of Array.isArray(targets) ? targets : []) {
    const r = byId.get(it.id);
    const ev = r && typeof r.evidence === 'string' ? r.evidence.trim() : '';
    if (r && r.resolution === 'resolved' && ev.length > 0) {
      reconfirm.push({ id: it.id, evidence: `${where} で再検証済み: ${ev}` });
    } else if (r && r.resolution === 'unresolved' && ev.length > 0) {
      reopen.push({ id: it.id, evidence: `${where} で再検証し解消根拠が不成立: ${ev}` });
    } else {
      reopen.push({ id: it.id, evidence: `${where} で再検証できず — 解消根拠を取り下げ（要確認）` });
    }
  }
  return { reconfirm, reopen };
}
