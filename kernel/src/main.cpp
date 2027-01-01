// policy-kernel: Unix-socket server. AF_UNIX only; never opens a TCP/UDP socket.
#include <poll.h>
#include <signal.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <unistd.h>

#include <cerrno>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <map>
#include <string>
#include <vector>

#include "kernel/kernel.hpp"

namespace {
volatile sig_atomic_t g_stop = 0;
void on_sig(int) { g_stop = 1; }
constexpr size_t kMaxLine = 8u << 20;

std::string default_path() {
  if (const char* s = getenv("QUAYLINE_KERNEL_SOCK")) if (*s) return s;
  std::string home;
  if (const char* h = getenv("QUAYLINE_HOME")) if (*h) home = h;
  if (home.empty()) {
    const char* u = getenv("HOME");
    home = std::string(u ? u : ".") + "/.quayline";
  }
  return home + "/run/kernel.sock";
}

bool mkdir_p(const std::string& dir) {
  std::string cur;
  for (size_t i = 0; i <= dir.size(); ++i) {
    if (i == dir.size() || dir[i] == '/') {
      if (!cur.empty() && cur != "/") {
        struct stat st;
        if (stat(cur.c_str(), &st) != 0) {
          if (mkdir(cur.c_str(), 0700) != 0 && errno != EEXIST) return false;
        }
      }
    }
    if (i < dir.size()) cur.push_back(dir[i]);
  }
  chmod(dir.c_str(), 0700);
  return true;
}

bool write_all(int fd, const std::string& s) {
  size_t off = 0;
  while (off < s.size()) {
    ssize_t n = send(fd, s.data() + off, s.size() - off, MSG_NOSIGNAL);
    if (n < 0) { if (errno == EINTR) continue; return false; }
    off += static_cast<size_t>(n);
  }
  return true;
}
}  // namespace

int main(int argc, char** argv) {
  // precedence: --socket <path> > positional argv[1] > $QUAYLINE_KERNEL_SOCK > $QUAYLINE_HOME/run/kernel.sock
  std::string path;
  for (int i = 1; i < argc; ++i) {
    std::string a = argv[i];
    if (a == "--socket" && i + 1 < argc) { path = argv[++i]; }
    else if (a.rfind("--socket=", 0) == 0) { path = a.substr(9); }
    else if (path.empty() && a.rfind("--", 0) != 0) { path = a; }
    else { fprintf(stderr, "usage: policy-kernel [--socket <path>]\n"); return 2; }
  }
  if (path.empty()) path = default_path();
  size_t slash = path.rfind('/');
  if (slash != std::string::npos && slash > 0 && !mkdir_p(path.substr(0, slash))) {
    fprintf(stderr, "policy-kernel: cannot create %s\n", path.substr(0, slash).c_str());
    return 1;
  }
  sockaddr_un addr{};
  addr.sun_family = AF_UNIX;
  if (path.size() >= sizeof(addr.sun_path)) { fprintf(stderr, "policy-kernel: socket path too long\n"); return 1; }
  memcpy(addr.sun_path, path.c_str(), path.size() + 1);

  struct sigaction sa{};
  sa.sa_handler = on_sig;
  sigaction(SIGINT, &sa, nullptr);
  sigaction(SIGTERM, &sa, nullptr);
  signal(SIGPIPE, SIG_IGN);

  // Refuse to steal a live socket; remove a stale one.
  struct stat st;
  if (lstat(path.c_str(), &st) == 0) {
    if (!S_ISSOCK(st.st_mode)) { fprintf(stderr, "policy-kernel: %s exists and is not a socket\n", path.c_str()); return 1; }
    int probe = socket(AF_UNIX, SOCK_STREAM, 0);
    if (probe >= 0 && connect(probe, reinterpret_cast<sockaddr*>(&addr), sizeof addr) == 0) {
      fprintf(stderr, "policy-kernel: already running on %s\n", path.c_str());
      return 1;
    }
    if (probe >= 0) close(probe);
    unlink(path.c_str());
  }
  int ls = socket(AF_UNIX, SOCK_STREAM, 0);
  if (ls < 0) { perror("socket"); return 1; }
  umask(0177);
  if (bind(ls, reinterpret_cast<sockaddr*>(&addr), sizeof addr) != 0) { perror("bind"); return 1; }
  chmod(path.c_str(), 0600);
  if (listen(ls, 16) != 0) { perror("listen"); return 1; }
  fprintf(stderr, "policy-kernel: listening on %s\n", path.c_str());

  std::map<int, std::string> bufs;
  while (!g_stop) {
    std::vector<pollfd> fds{{ls, POLLIN, 0}};
    for (auto& kv : bufs) fds.push_back({kv.first, POLLIN, 0});
    int r = poll(fds.data(), fds.size(), 500);
    if (r < 0) { if (errno == EINTR) continue; perror("poll"); break; }
    if (r == 0) continue;
    if (fds[0].revents & POLLIN) {
      int c = accept(ls, nullptr, nullptr);
      if (c >= 0) { if (bufs.size() >= 64) close(c); else bufs[c] = ""; }
    }
    for (size_t i = 1; i < fds.size(); ++i) {
      if (!(fds[i].revents & (POLLIN | POLLHUP | POLLERR))) continue;
      int fd = fds[i].fd;
      char tmp[65536];
      ssize_t n = recv(fd, tmp, sizeof tmp, 0);
      if (n <= 0) { close(fd); bufs.erase(fd); continue; }
      std::string& b = bufs[fd];
      b.append(tmp, static_cast<size_t>(n));
      bool drop = false;
      size_t nl;
      while ((nl = b.find('\n')) != std::string::npos) {
        std::string line = b.substr(0, nl);
        b.erase(0, nl + 1);
        if (!line.empty() && line.back() == '\r') line.pop_back();
        if (line.empty()) continue;
        if (!write_all(fd, kernel::handle_request_line(line) + "\n")) { drop = true; break; }
      }
      if (!drop && b.size() > kMaxLine) {
        write_all(fd, R"({"id":null,"error":{"code":"BAD_REQUEST","message":"line too long"}})" "\n");
        drop = true;
      }
      if (drop) { close(fd); bufs.erase(fd); }
    }
  }
  for (auto& kv : bufs) close(kv.first);
  close(ls);
  unlink(path.c_str());
  return 0;
}
