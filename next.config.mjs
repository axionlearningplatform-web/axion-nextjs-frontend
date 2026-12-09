/** @type {import('next').NextConfig} */
const nextConfig = {
  reactCompiler: true,
  // Dev only: let other devices on the home Wi-Fi (e.g. the iPad) load Next's JS.
  allowedDevOrigins: ["192.168.*.*"],
  /**
   * Handwriting marking POSTs carry multi-page PNG data URLs — default limits can break JSON parsing.
   * @see https://nextjs.org/docs/app/api-reference/next-config-js/serverActions
   */
  experimental: {
    serverActions: {
      bodySizeLimit: "32mb",
    },
  },
  /**
   * Cross-origin isolation lets the free on-device speech models (Whisper and
   * Kokoro in the Voice tab) use several CPU threads instead of one (~3-4x faster).
   * "credentialless" still allows public cross-origin resources (e.g. TikZJax in
   * the question editor). Browsers without support simply stay single-threaded.
   */
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
          { key: "Cross-Origin-Embedder-Policy", value: "credentialless" },
        ],
      },
    ];
  },
};

export default nextConfig;
