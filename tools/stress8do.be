# stress 8 DO: dau vao inp.a0..a7 (thanh ghi 90..97)
var t3 = nil
var p4 = false
var s4 = false
var cnt5 = 0
var prev5 = nil
var st6 = 0
var t6 = 0
def v(i)
  return val("inp.a" + str(i))
end
def loop()
  var a0 = v(0)
  var a1 = v(1)
  var a2 = v(2)
  var a3 = v(3)
  var a4 = v(4)
  var a5 = v(5)
  # DO1: hysteresis 400..600 (mat so lieu: tat)
  if a0 == nil
    set_do(1, false)
  elif a0 > 600
    set_do(1, true)
  elif a0 < 400
    set_do(1, false)
  end
  # DO2: lien dong - chi bat khi a1 > 100 va DO1 dang tat
  set_do(2, a1 != nil && a1 > 100 && !get_do(1))
  # DO3: tre bat 3 giay, tat ngay khi a2 = 0
  if a2 != nil && a2 > 0
    if t3 == nil t3 = now() end
    if now() - t3 >= 3 set_do(3, true) end
  else
    t3 = nil
    set_do(3, false)
  end
  # DO4: xung 1,5 giay moi khi a3 chuyen tu 0 len > 0
  var hi4 = a3 != nil && a3 > 0
  if hi4 && !p4 do_pulse(4, 1500) end
  p4 = hi4
  var o4 = get_do(4)
  if o4 && !s4 log("P4 len " + str(now())) end   # dong KHAC nhau moi lan (nhat ky bo dong giong het dong truoc)
  s4 = o4
  # DO5: dem so lan a4 doi gia tri, bat khi le
  if a4 != nil
    if prev5 != nil && a4 != prev5 cnt5 += 1 end
    prev5 = a4
  end
  set_do(5, cnt5 % 2 == 1)
  # DO6 -> DO7: tuan tu khi a5 = 1 (DO6 2 giay, roi DO7 2 giay), a5 = 0 thi dua ve ban dau
  if a5 == nil || a5 == 0
    st6 = 0
    set_do(6, false)
    set_do(7, false)
  elif st6 == 0
    st6 = 1
    t6 = now()
    set_do(6, true)
  elif st6 == 1 && now() - t6 >= 2
    st6 = 2
    t6 = now()
    set_do(6, false)
    set_do(7, true)
  elif st6 == 2 && now() - t6 >= 2
    st6 = 3
    set_do(7, false)
  end
  # DO8: da so 2/3 (a0 > 600, a1 > 100, a2 > 0)
  var n = 0
  if a0 != nil && a0 > 600 n += 1 end
  if a1 != nil && a1 > 100 n += 1 end
  if a2 != nil && a2 > 0 n += 1 end
  set_do(8, n >= 2)
end
