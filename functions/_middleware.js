/**
 * ĐÃ ĐÓNG (12/2026): giao diện máy tính chuyển sang App_ThongKeNS (Vercel) tại /web/ – dùng chung service account,
 * đăng nhập Google và phân quyền với app điện thoại, không cần cấu hình khoá riêng ở Cloudflare.
 * Mọi request vào địa chỉ cũ → chuyển hướng 301 sang địa chỉ mới, giữ nguyên ?query (link chia sẻ ?q=…&phieu=…);
 * phần #hash trình duyệt tự giữ khi chuyển hướng.
 */
const TARGET = 'https://thongkenghiason.vercel.app/web/';

export async function onRequest({ request }) {
  const u = new URL(request.url);
  const to = new URL(TARGET);
  to.search = u.search;
  if (!to.searchParams.has('giaodien')) to.searchParams.set('giaodien', 'web'); // người cũ quen giao diện máy tính
  return Response.redirect(to.toString(), 301);
}
