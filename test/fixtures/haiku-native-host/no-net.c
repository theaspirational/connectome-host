#include <linux/filter.h>
#include <linux/seccomp.h>
#include <stddef.h>
#include <sys/prctl.h>
#include <sys/socket.h>
#include <sys/syscall.h>
#include <unistd.h>
#include <errno.h>
#define L(field) BPF_STMT(BPF_LD|BPF_W|BPF_ABS,offsetof(struct seccomp_data,field))
#define EQ(value,yes,no) BPF_JUMP(BPF_JMP|BPF_JEQ|BPF_K,value,yes,no)
#define RET(value) BPF_STMT(BPF_RET|BPF_K,value)
int main(int argc,char **argv) {
  struct sock_filter f[]={ L(nr), EQ(SYS_socket,2,0), EQ(SYS_socketpair,1,0),
#ifdef SYS_io_uring_setup
    EQ(SYS_io_uring_setup,2,3),
#else
    RET(SECCOMP_RET_ALLOW),
#endif
    L(args[0]), EQ(AF_UNIX,1,0), RET(SECCOMP_RET_ERRNO|EPERM), RET(SECCOMP_RET_ALLOW) };
  struct sock_fprog prog={sizeof(f)/sizeof(*f),f};
  if(argc<2 || prctl(PR_SET_NO_NEW_PRIVS,1,0,0,0) || prctl(PR_SET_SECCOMP,SECCOMP_MODE_FILTER,&prog)) return 125;
  execv(argv[1],argv+1); return 126;
}
