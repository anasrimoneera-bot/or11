import { useState } from 'react';

function legacyCopy(text) {
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { ok = false; }
  document.body.removeChild(ta);
  return ok;
}

// 复制到剪贴板，成功返回 true。浏览器不让用剪贴板接口（非 https / 没权限）时用老办法，再不行就弹框让人手动复制
export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    if (legacyCopy(text)) return true;
    window.prompt('复制下面的内容：', text);
    return false;
  }
}

// 复制一段文字到剪贴板（类目英文名等），点完显示「已复制」；不会触发外层的点击（如选中分类）
export default function CopyButton({ text, title = '复制', className = '' }) {
  const [done, setDone] = useState(false);
  const copy = async (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (!(await copyText(text))) return;
    setDone(true);
    setTimeout(() => setDone(false), 1500);
  };
  return (
    <button type="button" onClick={copy} title={`${title}：${text}`} aria-label={title}
      className={`shrink-0 text-xs rounded px-1 transition-colors ${done ? 'text-green-600' : 'text-gray-400 hover:text-brand'} ${className}`}>
      {done ? '已复制' : '⧉'}
    </button>
  );
}
