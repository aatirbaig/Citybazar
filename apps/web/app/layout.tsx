import './globals.css';
import { Providers } from './providers';

export const metadata = { title: 'City Bazar OS', description: 'Retail ERP and POS by Caelion' };

const themeScript = `try{if(localStorage.getItem('cbos.theme')==='dark'||(!localStorage.getItem('cbos.theme')&&matchMedia('(prefers-color-scheme: dark)').matches))document.documentElement.classList.add('dark')}catch(e){}`;

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head><script dangerouslySetInnerHTML={{ __html: themeScript }} /></head>
      <body><Providers>{children}</Providers></body>
    </html>
  );
}
