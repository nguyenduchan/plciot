'use strict';
/**
 * Đang chạy trong app Android? (app mở index.html?src=androidapp). Google Play cấm bán / dẫn tới cách trả tiền khác ngay trong app,
 * nên trong app ẩn bảng giá, "Nạp điểm", "Chat để mua" và kênh Nâng cấp. Nhớ theo phiên: mở bằng trình duyệt thường không bị ảnh hưởng.
 */
(function () {
  let on = false;
  try {
    if (/[?&]src=androidapp(&|$)/.test(location.search) || /^android-app:\/\/net\.dieukhientudong\.plc/.test(document.referrer)) sessionStorage.setItem('inAndroidApp', '1');
    on = sessionStorage.getItem('inAndroidApp') === '1';
  } catch { on = /[?&]src=androidapp(&|$)/.test(location.search); }
  window.IN_ANDROID_APP = on;
  if (on) document.documentElement.classList.add('in-android-app');
}());
