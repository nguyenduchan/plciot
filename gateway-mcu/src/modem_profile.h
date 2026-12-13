// Cấu hình mặc định cho modem 4G (mã "usr-dr502") — DỮ LIỆU, không phải mã: cùng nội dung với cloud/app/src/hw/usr-dr502.json.
// Server gửi bản khác xuống được từ xa (không cần nạp firmware): lưu ở flash, không nối được cloud trong kModemProfileTrialMs thì tự bỏ.
#pragma once
inline constexpr const char* kModemProfileDefault = R"json({"id":"usr-dr502","set":[
 {"at":"SOCKDEN","v":"OFF"},{"at":"SOCKABKEN","v":"OFF","opt":true},{"at":"SOCKBBKEN","v":"OFF","opt":true},
 {"at":"REGEN","v":"OFF"},{"at":"HEARTEN","v":"OFF"},{"at":"CACHEN","v":"OFF"},
 {"at":"UARTFT","v":"10"},{"at":"UARTFL","v":"1024"},{"at":"NATEN","v":"OFF"},
 {"at":"SAFEATEN","v":"OFF","opt":true},{"at":"RSTIM","v":"0"}],
"cmd":{"enter":"+++","ack":"a","ready":"+ok","probe":"AT","login":"AT+SIGNINAT=usr_cn","exit":"AT+ENTM","save":"AT+S","restart":"AT+Z","factory":"AT+CLEAR","csq":"CSQ","sysinfo":"SYSINFO","iccid":"ICCID","imei":"IMEI","cnum":"CNUM","cip":"CIP","cclk":"CCLK","ver":"VER","smsMode":["AT+WKMOD=SMS","AT+DSTNUM={to}","AT+SMSFLT=OFF"],"smsModeOpt":["AT+VOLTEEN=ON"],"netMode":["AT+WKMOD=NET"],"smsNumber":"191","balance":"TK","data":"KTTK","promo":"KMKM"}})json";
