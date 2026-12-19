// 全文標註與判讀代碼（與 index.html 的 VIC/REL/CIR/CRN/ADN/TN 一致；照抄原伺服器）
export const STATUSES = ['ok', 'bad', 'todo'];
export const STANCES = ['Y', 'N', 'Q', 'X']; // X＝非補強段落（剔除）
export const STANCE_X = 'X';
export const TYPE_CODES = new Set('ABCDEFGHIJKLMNOPQRSTZ'.split(''));

export const VIC = { a: '未滿7歲', b: '7至未滿14歲', c: '14至未滿16歲', d: '16至未滿18歲', e: '成年', u: '不明' };
export const REL = { F: '家內親屬', L: '伴侶、前任、追求者', T: '師生、教練、補習班', W: '職場', C: '醫療、宗教、照護等信賴關係',
  K: '熟識友人、鄰居、同學', N: '網路交友、初次見面', S: '陌生人', Z: '其他', U: '不明' };
export const CIR = { D: '酒醉', M: '藥物迷藥', S: '睡眠中', I: '身心或智能障礙', G: '多名加害人', V: '性影像', P: '對價或性交易',
  N: '同一被告多名被害人', O: '權勢或職務利用' };
export const CRN = { 1: '歷次陳述一致', 2: '細節具體', 3: '與客觀事證相符', 4: '無誣陷動機', 5: '有誣陷動機或糾紛', 6: '前後不一、矛盾、誇大',
  7: '案發前後反應與常情', 8: '年幼、智能、精神狀態', 9: '延遲揭露的原因', 10: '誘導、暗示、詢問不當', 11: '其他' };
export const ADN = { 1: '警詢筆錄', 2: '偵查中未具結陳述', 3: '司法詢問員、兒少詢問程序', 4: '傳聞證人', 5: '測謊', 6: '精神心理鑑定、醫療紀錄',
  7: '錄音錄影對話照片', 8: '自白任意性', 9: '其他' };
// 注意：TN 的鍵順序（A…T、Z）影響一致性表與代碼表的列順序，與原伺服器相同
export const TN = { A: '事後情緒反應', B: '創傷、鑑定、諮商', C: '驗傷、傷勢', D: 'DNA、生物跡證', E: '被告供述', F: '道歉、和解', G: '通訊對話',
  H: '錄音錄影照片', I: '通聯行蹤', J: '測謊', K: '日記書信', L: '懷孕性病', M: '扣案物、現場跡證', N: '其他被害人',
  O: '被害人事後行為', P: '目擊在場人', Q: '社工教師醫師紀錄', R: '轉述被害經過', S: '被害人其他陳述', T: '前科品格', Z: '其他' };
export const TN_KEYS = Object.keys(TN); // A…T、Z（物件的字串鍵依加入順序）

export const SRC_N = { m: '模型通讀', s: '最高法院全文判讀', u: '研究者新增' };
export const KN_ALL = { Y: '法院肯認', N: '法院否定', Q: '指摘原審未審酌', X: '非補強段落（剔除）', U: '研究者新增' };
export const RES_N = { G: '有罪', A: '無罪', M: '部分有罪部分無罪', R: '撤銷發回', Z: '程序或其他' };
export const CHG_N = { S: '與前審結論相同', C: '與前審結論不同', R: '發回', '-': '第一審或不明' };

export function codeList(s, names, signs) {
  // '1+,6-' → '歷次陳述一致（+）、前後不一…（-）'
  const out = [];
  for (const x of (s || '').split(',')) {
    if (x) {
      const k = x.slice(0, -1), g = x.slice(-1);
      out.push(`${names[k] ?? k}（${signs[g] ?? g}）`);
    }
  }
  return out.join('、');
}

export function codebookRows() {
  const rows = [];
  for (const [k, v] of Object.entries(KN_ALL)) rows.push(['段落.判定', k, v]);
  for (const [k, v] of Object.entries(TN)) rows.push(['段落.證據類型', k, v]);
  for (const [k, v] of Object.entries(SRC_N)) rows.push(['段落.來源', k, v]);
  for (const [x, y] of [['裁決', '管理者裁決'], ['兩人一致', '重複判讀兩人一致'], ['單人確認', '一位研究生確認'],
    ['模型（未確認）', '尚無研究生完成，沿用模型判讀'], ['待裁決', '兩人不一致、尚未裁決，最終值留空'],
    ['研究者新增（未完成）', '研究生新增但尚未按本則完成']]) rows.push(['段落.最終來源', x, y]);
  for (const [k, v] of Object.entries(RES_N)) rows.push(['判決.判決結果', k, v]);
  for (const k of ['S', 'C', 'R', '-']) rows.push(['判決.相對前審', k, CHG_N[k]]);
  for (const [k, v] of Object.entries(VIC)) rows.push(['判決.被害人年齡', k, v]);
  for (const [k, v] of Object.entries(REL)) rows.push(['判決.雙方關係', k, v]);
  for (const [k, v] of Object.entries(CIR)) rows.push(['判決.情境（可複選，代碼串接）', k, v]);
  rows.push(['判決.肯認_X／否定_X', '1／0', '該判決最終值中有／沒有肯認（或否定）X 類補強的段落']);
  for (const [k, v] of Object.entries(CRN)) rows.push(['憑信性.因素', k, v]);
  rows.push(['憑信性.方向', '+／-', '提高／降低指述的可信度']);
  for (const [k, v] of Object.entries(ADN)) rows.push(['證據能力.證據', k, v]);
  rows.push(['證據能力.結論', 'Y／N', '有／無證據能力']);
  for (const [k, v] of [['J', '最高法院裁判'], ['P', '判例'], ['L', '大法庭裁定'], ['I', '大法官解釋'], ['K', '憲法法庭判決']]) rows.push(['先例引用.種類', k, v]);
  rows.push(['先例引用.補強語境', '1／0', '引用處前後 200 字內有／沒有「補強」']);
  return rows;
}

export const README_TXT = (at, ver, dver) => `補強證據審閱台　研究資料（${at} 匯出，系統版本 ${ver}，資料版本 ${dver}）

各表說明
- 判決：每則裁判一列。判決結果、被害人年齡、雙方關係、情境、無罪或發回理由、欠缺的補強為模型全文標註（未經研究生確認）；
  分配人數、完成人數、段落數、已定案段落數、肯認_X、否定_X 依「段落」表的最終值計算。
- 段落：每個補強證據段落一列，含模型判讀、各判讀者的判讀、最終值與最終來源（代碼見「代碼表」）。
  最終值優先順序：管理者裁決 > 兩人一致 > 單人確認 > 模型（未確認）。「待裁決」者最終值留空。
- 原始標註：每位研究者對每個段落的原始紀錄（「改判定」「改類型」空白表示沿用模型）。
- 憑信性、證據能力：模型全文標註的段落與原文（起點、長度為該判決全文的字元位置）。
- 審級鏈：同一案件的前後審；先例引用：判決引用的最高法院裁判、判例、大法庭、釋字、憲判。
- 一致性：重複判讀且兩人皆完成的判決，判定與各證據類型的一致率與 Cohen's Kappa。
- 判決全文另以「判決全文文字檔」匯出，檔名開頭為判決編號，可與各表的判決編號對應。

CSV 為 UTF-8（含 BOM），Excel、SPSS、Stata、R 皆可直接讀取。
`;
