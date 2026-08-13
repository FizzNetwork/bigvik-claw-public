"""BigVik local server - NO CACHE edition"""
import http.server, socketserver, os, webbrowser

os.chdir(os.path.dirname(os.path.abspath(__file__)))
PORT = 8477

class NoCacheHandler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        '.js': 'application/javascript',
        '.mjs': 'application/javascript',
    }
    def end_headers(self):
        self.send_header('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0')
        self.send_header('Pragma', 'no-cache')
        self.send_header('Expires', '0')
        super().end_headers()
    def log_message(self, *a):
        pass  # silence access log

print(f"BigVik AI running at http://localhost:{PORT}")
webbrowser.open(f"http://localhost:{PORT}/index.html")
with socketserver.TCPServer(("", PORT), NoCacheHandler) as s:
    s.serve_forever()
