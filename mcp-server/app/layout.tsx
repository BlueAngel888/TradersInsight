import "./globals.css";

export const metadata = {
  title: "TradersInsight",
  robots: { index: false },
  appleWebApp: { capable: true, title: "TradersInsight", statusBarStyle: "black-translucent" },
};

export const viewport = { width: "device-width", initialScale: 1, themeColor: "#0b0f17" };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="ro">
      <body>{children}</body>
    </html>
  );
}
