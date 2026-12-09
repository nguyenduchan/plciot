'use strict';
/* Cửa sổ cài đặt gateway (devices.js) đặt window.GwScope = "site/device"; các khung logic / cập nhật / hỗ trợ từ xa / 4G / báo mất
   chỉ hiện đúng gateway đó. Chưa đặt (null) → không lọc. */
window.inScope = (x) => !window.GwScope || `${x.site}/${x.device}` === window.GwScope;
