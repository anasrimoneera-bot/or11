// 浏览器书签「B2BSXLJ 抓 ASIN」：代码在 amazonHelper.src.js（Chrome 扩展「B2BSXLJ 亚马逊助手」用同一份），
// 在亚马逊搜索结果页上点一下：改配送邮编 → 取核心词 + 场景词的前 30 个自然结果和搜索结果数 → 搜索框联想词 → 发回 ERP；
// 网址带 b2bkws 时改成数这些关键词的搜索结果数。
import SRC from './amazonHelper.src.js?raw';

// 书签里只放代码：去掉整行注释（字符串里的 // 不在行首，不受影响）
export const BOOKMARKLET_SOURCE = SRC.replace(/^\s*\/\/.*$/gm, '').replace(/\n{2,}/g, '\n').trim();
export const BOOKMARKLET = `javascript:${encodeURIComponent(BOOKMARKLET_SOURCE)}`;
export const HELPER_SOURCE = SRC;
