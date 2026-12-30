// 销售总表导入格式版本（写进 country_master_uploads.detail_imported）：
// 1 = 含商品资料（标题 / 属性 / 描述 / 分类 / 图片），2 = 再加父子变体（F-SKU / Color / Size）。
// 已保存的总表低于这个版本时，启动后由 adminProducts.reimportStoredMasters 用服务器上的总表文件自动补导。
// 单独放一个文件：主进程不能 require 子进程脚本 workers/masterImport.js（会在主进程里注册 IPC 监听）。
module.exports = { MASTER_FORMAT: 2 };
