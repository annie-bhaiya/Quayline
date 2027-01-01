// (d) Socket round trip against the real policy-kernel binary (argv[1]).
#include <signal.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <unistd.h>

#include "fixtures.hpp"

using namespace fx;
using kernel::json;

static std::string g_bin;

static int connect_to(const std::string& path) {
  for (int i = 0; i < 100; ++i) {
    int fd = socket(AF_UNIX, SOCK_STREAM, 0);
    sockaddr_un a{};
    a.sun_family = AF_UNIX;
    strncpy(a.sun_path, path.c_str(), sizeof a.sun_path - 1);
    if (connect(fd, reinterpret_cast<sockaddr*>(&a), sizeof a) == 0) return fd;
    close(fd);
    usleep(50000);
  }
  return -1;
}
static std::string read_line(int fd) {
  std::string s;
  char c;
  while (read(fd, &c, 1) == 1) { if (c == '\n') return s; s.push_back(c); }
  return s;
}
static void send_line(int fd, const std::string& l) { std::string x = l + "\n"; CHECK(write(fd, x.data(), x.size()) == (ssize_t)x.size()); }

struct Server {
  pid_t pid = -1;
  std::string path;
  Server(const std::vector<std::string>& args, const std::vector<std::pair<std::string, std::string>>& env, const std::string& p) : path(p) {
    pid = fork();
    if (pid == 0) {
      for (auto& e : env) setenv(e.first.c_str(), e.second.c_str(), 1);
      std::vector<char*> av{const_cast<char*>(g_bin.c_str())};
      for (auto& a : args) av.push_back(const_cast<char*>(a.c_str()));
      av.push_back(nullptr);
      execv(g_bin.c_str(), av.data());
      _exit(127);
    }
  }
  ~Server() {
    if (pid > 0) { kill(pid, SIGTERM); int st; waitpid(pid, &st, 0); }
  }
};
static std::string tmpdir() {
  char t[] = "/tmp/kernel-test-XXXXXX";
  return mkdtemp(t);
}

TEST(socket_round_trip_ping_check_malformed_and_sequential_clients) {
  std::string dir = tmpdir(), sock = dir + "/run/kernel.sock";
  Server s({"--socket", sock}, {}, sock);
  int fd = connect_to(sock);
  CHECK(fd >= 0);
  struct stat st;
  CHECK(stat(sock.c_str(), &st) == 0 && (st.st_mode & 0777) == 0600 && S_ISSOCK(st.st_mode));
  CHECK(stat((dir + "/run").c_str(), &st) == 0 && (st.st_mode & 0777) == 0700);

  send_line(fd, R"({"id":1,"method":"ping","params":{}})");
  json r = json::parse(read_line(fd));
  CHECK_EQ(r["result"]["version"].get<std::string>(), "1");
  CHECK_EQ(r["id"].get<int>(), 1);

  json req = {{"id", 2}, {"method", "check"}, {"params", transfer_req()}};
  send_line(fd, req.dump());
  r = json::parse(read_line(fd));
  CHECK_EQ(r["result"]["kind"].get<std::string>(), "ALLOW");
  CHECK_EQ(r["result"]["rule"].get<std::string>(), "POLICY_OK");
  CHECK_EQ(r["result"]["approvalId"].get<std::string>().size(), (size_t)66);

  send_line(fd, "this is not json");
  r = json::parse(read_line(fd));
  CHECK_EQ(r["error"]["code"].get<std::string>(), "PARSE_ERROR");
  send_line(fd, R"({"id":3,"method":"ping"})");  // connection still healthy after garbage
  CHECK_EQ(json::parse(read_line(fd))["id"].get<int>(), 3);

  // pipelined requests in one write, answered in order
  std::string two = R"({"id":10,"method":"ping"})" "\n" R"({"id":11,"method":"ping"})" "\n";
  CHECK(write(fd, two.data(), two.size()) == (ssize_t)two.size());
  CHECK_EQ(json::parse(read_line(fd))["id"].get<int>(), 10);
  CHECK_EQ(json::parse(read_line(fd))["id"].get<int>(), 11);
  close(fd);

  // second, sequential client
  int fd2 = connect_to(sock);
  CHECK(fd2 >= 0);
  send_line(fd2, R"({"id":4,"method":"ping"})");
  CHECK_EQ(json::parse(read_line(fd2))["id"].get<int>(), 4);
  close(fd2);

  // a second instance on the same path refuses to start
  pid_t p = fork();
  if (p == 0) { if (!freopen("/dev/null", "w", stderr)) _exit(126); execl(g_bin.c_str(), g_bin.c_str(), "--socket", sock.c_str(), (char*)nullptr); _exit(127); }
  int stt = 0; waitpid(p, &stt, 0);
  CHECK(WIFEXITED(stt) && WEXITSTATUS(stt) != 0);
}

TEST(socket_path_precedence_env_and_al_home) {
  std::string dir = tmpdir();
  {  // QUAYLINE_HOME default
    std::string expect = dir + "/home/run/kernel.sock";
    Server s({}, {{"QUAYLINE_HOME", dir + "/home"}, {"QUAYLINE_KERNEL_SOCK", ""}}, expect);
    int fd = connect_to(expect);
    CHECK(fd >= 0);
    if (fd >= 0) { send_line(fd, R"({"id":1,"method":"ping"})"); CHECK(read_line(fd).find("\"version\"") != std::string::npos); close(fd); }
  }
  {  // QUAYLINE_KERNEL_SOCK beats QUAYLINE_HOME
    std::string e = dir + "/env.sock";
    Server s({}, {{"QUAYLINE_HOME", dir + "/home2"}, {"QUAYLINE_KERNEL_SOCK", e}}, e);
    int fd = connect_to(e);
    CHECK(fd >= 0);
    if (fd >= 0) close(fd);
  }
  {  // --socket beats QUAYLINE_KERNEL_SOCK
    std::string a = dir + "/arg.sock", e = dir + "/env2.sock";
    Server s({"--socket", a}, {{"QUAYLINE_KERNEL_SOCK", e}}, a);
    int fd = connect_to(a);
    CHECK(fd >= 0);
    if (fd >= 0) close(fd);
    struct stat st;
    CHECK(stat(e.c_str(), &st) != 0);
  }
}

TEST(socket_removed_on_sigterm) {
  std::string dir = tmpdir(), sock = dir + "/k.sock";
  {
    Server s({"--socket", sock}, {}, sock);
    int fd = connect_to(sock);
    CHECK(fd >= 0);
    close(fd);
  }
  struct stat st;
  CHECK(stat(sock.c_str(), &st) != 0);
}

int main(int argc, char** argv) {
  if (argc < 2) { printf("usage: test_socket <policy-kernel binary>\n"); return 2; }
  g_bin = argv[1];
  return tiny::run();
}
