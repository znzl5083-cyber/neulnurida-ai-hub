/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  // 허브는 항상 서버(Postgres)에서 상태를 읽으므로 정적 최적화를 쓰지 않는다.
  experimental: {},
};

export default nextConfig;
