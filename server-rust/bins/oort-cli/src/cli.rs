//! The command line (ADR-0216 D10 「1차 명령」). Nothing here takes a secret as an argument.

use clap::{Args, Parser, Subcommand, ValueEnum};

use crate::attachments::Tool;
use crate::store::StoragePref;

/// Names of the operator script `scripts/oort` (ADR-0216 D10 rule 1): reserved, never used here.
pub const RESERVED_COMMAND_NAMES: [&str; 7] = [
    "doctor", "status", "logs", "upgrade", "backup", "restore", "member",
];

#[derive(Parser, Debug)]
#[command(
    name = "oort",
    about = "터미널에서 oort를 써요 (서버 운영 도구는 scripts/oort예요)",
    disable_version_flag = true,
    disable_help_subcommand = true
)]
pub struct Cli {
    /// 버전을 알려 줘요
    #[arg(short = 'V', long = "version")]
    pub version: bool,
    #[command(flatten)]
    pub global: Global,
    #[command(subcommand)]
    pub command: Option<Command>,
}

#[derive(Args, Debug, Clone)]
pub struct Global {
    /// 결과를 JSON 문서 하나로 (오류는 표준에러에 JSON)
    #[arg(long, global = true)]
    pub json: bool,
    /// oort 서버 주소 (환경 변수 OORT_SERVER)
    #[arg(long, global = true, value_name = "URL")]
    pub server: Option<String>,
    /// 워크스페이스 id (환경 변수 OORT_WORKSPACE)
    #[arg(long, global = true, value_name = "ID")]
    pub workspace: Option<String>,
}

#[derive(Subcommand, Debug)]
pub enum Command {
    /// 로그인해요 (기본은 브라우저 승인)
    Login(LoginArgs),
    /// 서버에서 이 로그인을 끝내고 저장된 자격을 지워요 (`--here`면 이 폴더를 떼요)
    Logout(LogoutArgs),
    /// 이 컴퓨터에서 프로젝트에 붙인 폴더를 보여 줘요
    Attached(AttachedArgs),
    /// 지금 어느 서버·워크스페이스에 어떤 권한으로 붙어 있는지 보여 줘요
    Whoami,
    /// 볼 수 있는 채널을 보여 줘요
    Channels,
    /// 채널(또는 스레드)의 메시지를 오래된 것부터 읽어요
    Read(ReadArgs),
    /// 메시지를 보내요 (바로 전송돼요)
    Post(PostArgs),
    /// 내 inbox를 읽어요 (읽음 처리는 하지 않아요)
    Inbox(InboxArgs),
    /// 볼 수 있는 채널의 메시지를 검색해요
    Search(SearchArgs),
    /// 메시지에 반응을 달거나 떼요 (`--remove`)
    React(ReactArgs),
    /// 1:1 DM을 열어요
    Dm(DmArgs),
    /// 워크스페이스 멤버를 보여 줘요
    Members(MembersArgs),
    /// 채널 하나 또는 받은함 한 건을 읽음 처리해요
    MarkRead(MarkReadArgs),
    /// 업무를 보거나 만들어요
    Work(WorkArgs),
    /// 지금 쓸 토큰을 표준출력으로 내보내요
    Token(TokenArgs),
    /// Claude Code·Codex 같은 도구에 붙일 stdio MCP 서버 (붙인 폴더의 연결을 써요)
    Mcp(McpArgs),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
pub enum StorageArg {
    /// 키체인이 있으면 키체인, 없는 환경에서만 파일
    Auto,
    /// 파일(0600)에 저장
    File,
    /// 키체인에 저장 (없으면 오류)
    Keychain,
}

impl From<StorageArg> for StoragePref {
    fn from(value: StorageArg) -> StoragePref {
        match value {
            StorageArg::Auto => StoragePref::Auto,
            StorageArg::File => StoragePref::File,
            StorageArg::Keychain => StoragePref::Keychain,
        }
    }
}

#[derive(Args, Debug)]
pub struct LoginArgs {
    /// 승인 화면에 보일 이 기기의 이름 (기본: 「oort CLI · macOS」)
    #[arg(long, value_name = "이름")]
    pub name: Option<String>,
    /// 브라우저를 열지 않고 주소만 보여 줘요 (같은 기기의 브라우저용이에요)
    #[arg(long)]
    pub no_browser: bool,
    /// 표준입력에서 카드 토큰 한 줄을 읽어 저장해요 (토큰을 인자로 받지 않아요)
    #[arg(long)]
    pub with_token: bool,
    /// 지금 폴더에 붙여요: 프로젝트 하나로 좁힌 연결을 여기서 연 도구만 써요 (하나의 로그인은 그대로예요)
    #[arg(long)]
    pub here: bool,
    /// 자격을 어디에 둘지
    #[arg(long, value_enum, default_value_t = StorageArg::Auto)]
    pub storage: StorageArg,
}

#[derive(Args, Debug)]
pub struct LogoutArgs {
    /// 지금 폴더에 붙인 연결을 끊고 떼요 (하나의 로그인은 그대로예요)
    #[arg(long, conflicts_with = "connection")]
    pub here: bool,
    /// 이 번호의 연결을 끊고 떼요 (`oort attached`에 보여요)
    #[arg(long, value_name = "연결 번호")]
    pub connection: Option<String>,
}

#[derive(Args, Debug)]
pub struct AttachedArgs {
    /// 읽을 수 없게 된 목록을 이름을 바꿔 남기고, 빈 목록으로 다시 시작해요
    #[arg(long)]
    pub start_over: bool,
}

#[derive(Args, Debug)]
pub struct McpArgs {
    /// 이 항목을 넣은 도구 (폴더에 도구마다 연결이 있을 때 자기 것을 써요)
    #[arg(long, value_enum, value_name = "도구")]
    pub tool: Option<Tool>,
    /// 붙이지 않은 폴더에서는 하나의 로그인을 써요 (붙인 폴더에서는 그대로 붙인 연결이에요)
    #[arg(long)]
    pub anywhere: bool,
}

#[derive(Args, Debug)]
pub struct ReadArgs {
    /// `#이름` 또는 채널 id
    pub channel: String,
    /// 이 루트 메시지 id의 스레드를 읽어요
    #[arg(long, value_name = "루트 id")]
    pub thread: Option<String>,
    /// 이 seq보다 새 메시지만 (오래된 쪽에서 새 쪽으로)
    #[arg(long, value_name = "seq")]
    pub since: Option<i64>,
    /// 이 seq보다 오래된 메시지만
    #[arg(long, value_name = "seq")]
    pub before: Option<i64>,
    /// 한 번에 가져올 개수 (1~200)
    #[arg(long, value_name = "N")]
    pub limit: Option<u32>,
}

#[derive(Args, Debug)]
pub struct PostArgs {
    /// `#이름` 또는 채널 id
    pub channel: String,
    /// 이 루트 메시지 id의 스레드에 답해요
    #[arg(long, value_name = "루트 id")]
    pub thread: Option<String>,
    /// 이 메시지 id를 인용해 답해요
    #[arg(long, value_name = "id")]
    pub reply_to: Option<String>,
    /// 같은 값으로 다시 보내면 한 번만 반영돼요 (생략하면 새로 만들어요)
    #[arg(long, value_name = "uuid")]
    pub client_msg_id: Option<String>,
    /// 보낼 글 (`-`이면 표준입력)
    pub text: String,
}

#[derive(Args, Debug)]
pub struct InboxArgs {
    /// 한 번에 가져올 개수
    #[arg(long, value_name = "N")]
    pub limit: Option<u32>,
}

#[derive(Args, Debug)]
pub struct SearchArgs {
    /// 찾을 말 (2자 이상)
    pub query: String,
    /// 이 채널 안에서만 찾아요 (`#이름` 또는 채널 id)
    #[arg(long, value_name = "채널")]
    pub channel: Option<String>,
    /// 한 번에 가져올 개수 (1~50)
    #[arg(long, value_name = "N")]
    pub limit: Option<u32>,
    /// 다음 쪽 커서
    #[arg(long, value_name = "커서")]
    pub cursor: Option<String>,
}

#[derive(Args, Debug)]
pub struct ReactArgs {
    /// 대상 메시지 id
    pub message: String,
    /// 이모지 하나 또는 `:팀이모티콘:`
    pub emoji: String,
    /// 달기가 아니라 내 반응을 떼요
    #[arg(long)]
    pub remove: bool,
}

#[derive(Args, Debug)]
pub struct DmArgs {
    #[command(subcommand)]
    pub command: DmCommand,
}

#[derive(Subcommand, Debug)]
pub enum DmCommand {
    /// 상대 한 명과 1:1 DM을 열거나 이미 있는 방을 돌려줘요 (글은 `post`로 보내요)
    Open(DmOpenArgs),
}

#[derive(Args, Debug)]
pub struct DmOpenArgs {
    /// 상대 멤버 id (사람 또는 에이전트)
    pub member: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
pub enum MemberKindArg {
    /// 사람 멤버만
    Human,
    /// 에이전트 멤버만
    Agent,
}

impl MemberKindArg {
    pub fn as_str(self) -> &'static str {
        match self {
            MemberKindArg::Human => "human",
            MemberKindArg::Agent => "agent",
        }
    }
}

#[derive(Args, Debug)]
pub struct MembersArgs {
    /// 멤버 종류로 걸러요 (`human` 또는 `agent`)
    #[arg(long, value_enum)]
    pub kind: Option<MemberKindArg>,
    /// 한 번에 가져올 개수 (1~500)
    #[arg(long, value_name = "N")]
    pub limit: Option<u32>,
}

#[derive(Args, Debug)]
pub struct MarkReadArgs {
    /// 읽음 처리할 채널 하나 (`#이름` 또는 채널 id, `--seq`와 함께 써요)
    #[arg(conflicts_with = "inbox", requires = "seq")]
    pub channel: Option<String>,
    /// 여기까지 읽은 메시지 seq (0 이상)
    #[arg(
        long,
        value_name = "seq",
        requires = "channel",
        conflicts_with = "inbox"
    )]
    pub seq: Option<i64>,
    /// 읽음 처리할 받은함 항목 id 한 건
    #[arg(long, value_name = "항목 id", conflicts_with_all = ["channel", "seq"])]
    pub inbox: Option<String>,
}

#[derive(Args, Debug)]
pub struct WorkArgs {
    /// 이 명령을 부르는 도구 (폴더에 도구마다 연결이 있을 때 자기 것을 써요)
    #[arg(long, value_enum, value_name = "도구", global = true)]
    pub tool: Option<Tool>,
    #[command(subcommand)]
    pub command: WorkCommand,
}

#[derive(Subcommand, Debug)]
pub enum WorkCommand {
    /// 볼 수 있는 업무 목록을 읽어요
    List(WorkListArgs),
    /// 번호로 업무 한 건을 읽어요
    Get(WorkGetArgs),
    /// 내 업무를 한 건 만들어요
    Create(WorkCreateArgs),
    /// 채널 업무를 「진행 중」으로 옮겨요 (프로젝트 업무는 take로 가져와요)
    Start(WorkStartArgs),
    /// 내 업무에 지금 어디까지 했는지 한 줄 남겨요
    Report(WorkReportArgs),
    /// 내 업무에 PR·이슈 주소를 붙여요
    Link(WorkLinkArgs),
    /// 이 연결의 프로젝트에서 내 업무를 하나 가져와 쥐어요
    Take(WorkTakeArgs),
    /// 쥔 업무의 단계를 끝내고 쪽지와 함께 넘겨요 (가져올 때 받은 증표를 표준입력으로 줘요)
    HandOff(WorkHandOffArgs),
    /// 저장소 안내 파일에 붙일 글을 내보내요 (`>> AGENTS.md`)
    Guide(WorkGuideArgs),
}

#[derive(Args, Debug)]
pub struct WorkListArgs {
    /// 한 번에 가져올 개수 (1~100)
    #[arg(long, value_name = "N")]
    pub limit: Option<u32>,
    /// 다음 쪽 커서
    #[arg(long, value_name = "커서")]
    pub cursor: Option<String>,
}

#[derive(Args, Debug)]
pub struct WorkGetArgs {
    /// 읽을 업무 번호 (1 이상의 자연수)
    pub number: String,
}

#[derive(Args, Debug)]
pub struct WorkCreateArgs {
    /// 집 채널 (`#이름` 또는 채널 id)
    pub channel: String,
    /// 업무 제목 (1~200자)
    pub title: String,
    /// 같은 값으로 다시 보내면 한 번만 만들어져요 (생략하면 새로 만들어요)
    #[arg(long, value_name = "키")]
    pub client_request_id: Option<String>,
}

#[derive(Args, Debug)]
pub struct WorkStartArgs {
    /// 업무 번호 (1 이상의 자연수)
    pub number: String,
    /// 같은 값으로 다시 보내면 한 번만 반영돼요 (생략하면 새로 만들어요)
    #[arg(long, value_name = "UUID")]
    pub client_request_id: Option<String>,
}

#[derive(Args, Debug)]
pub struct WorkReportArgs {
    /// 업무 번호 (1 이상의 자연수)
    pub number: String,
    /// 업무를 볼 수 있는 사람들이 읽을 한 줄 (1~200자)
    pub text: String,
    /// 같은 값으로 다시 보내면 한 번만 반영돼요 (생략하면 새로 만들어요)
    #[arg(long, value_name = "UUID")]
    pub client_request_id: Option<String>,
}

#[derive(Args, Debug)]
pub struct WorkTakeArgs {
    /// 가져올 업무 번호 (생략하면 차례의 맨 앞 업무)
    pub number: Option<String>,
    /// 내 다른 세션이 쥔 것을 이어받아요 (번호와 함께)
    #[arg(long, requires = "number")]
    pub takeover: bool,
    /// 이 세션의 이름 (내 다른 세션에만 보여요)
    #[arg(long, value_name = "이름")]
    pub session: Option<String>,
    /// 같은 값으로 다시 보내면 한 번만 가져와요 (생략하면 새로 만들어요)
    #[arg(long, value_name = "UUID")]
    pub client_request_id: Option<String>,
}

#[derive(Args, Debug)]
pub struct WorkLinkArgs {
    /// 업무 번호 (1 이상의 자연수)
    pub number: String,
    /// GitHub(PR·이슈·커밋·브랜치·릴리스) 또는 Linear 이슈 주소
    pub url: String,
    /// 같은 값으로 다시 보내면 한 번만 반영돼요 (생략하면 새로 만들어요)
    #[arg(long, value_name = "UUID")]
    pub client_request_id: Option<String>,
}

#[derive(Args, Debug)]
pub struct WorkHandOffArgs {
    /// 쥔 업무 번호
    pub number: String,
    /// 한 일 (다음으로 넘길 때 꼭 적어요)
    #[arg(long, value_name = "글")]
    pub done: Option<String>,
    /// 결과물 (github.com · linear.app 주소)
    #[arg(long, value_name = "글")]
    pub results: Option<String>,
    /// 남은 것
    #[arg(long, value_name = "글")]
    pub left: Option<String>,
    /// 조심할 것
    #[arg(long, value_name = "글")]
    pub caution: Option<String>,
    /// 앞의 에이전트 단계로 되돌려요 (단계 id)
    #[arg(long, value_name = "단계", requires = "reason")]
    pub return_to: Option<String>,
    /// 되돌리는 까닭 한 줄
    #[arg(long, value_name = "글", requires = "return_to")]
    pub reason: Option<String>,
    /// 같은 값으로 다시 보내면 한 번만 넘겨요 (생략하면 새로 만들어요)
    #[arg(long, value_name = "UUID")]
    pub client_request_id: Option<String>,
}

#[derive(Args, Debug)]
pub struct WorkGuideArgs {
    /// 새 업무를 만들 채널 이름 (글에 그대로 들어가요)
    #[arg(long, value_name = "#채널")]
    pub channel: Option<String>,
}

#[derive(Args, Debug)]
pub struct TokenArgs {
    /// 헤더 도우미용 JSON (`{"Authorization":"Bearer …"}`)
    #[arg(long)]
    pub headers: bool,
}

#[cfg(test)]
mod tests {
    use clap::CommandFactory;

    use super::*;

    #[test]
    fn the_command_line_is_well_formed() {
        Cli::command().debug_assert();
    }

    #[test]
    fn no_subcommand_borrows_a_name_of_the_operator_script() {
        let command = Cli::command();
        for subcommand in command.get_subcommands() {
            assert!(
                !RESERVED_COMMAND_NAMES.contains(&subcommand.get_name()),
                "`oort {}` collides with scripts/oort",
                subcommand.get_name()
            );
        }
        let names: Vec<_> = command
            .get_subcommands()
            .map(|c| c.get_name().to_string())
            .collect();
        for expected in [
            "login",
            "logout",
            "attached",
            "whoami",
            "channels",
            "read",
            "post",
            "inbox",
            "search",
            "react",
            "dm",
            "members",
            "mark-read",
            "work",
            "token",
            "mcp",
        ] {
            assert!(names.iter().any(|name| name == expected), "{expected}");
        }
    }

    /// ADR-0216 증보 D33 · D34: a tool says which tool it is and nothing else. A flag that named a folder, a project or a
    /// connection would let a repository's settings point at another one.
    #[test]
    fn nothing_on_the_command_line_names_a_folder_or_a_connection_to_use() {
        let command = Cli::command();
        let flags = |name: &str| -> Vec<String> {
            command
                .find_subcommand(name)
                .expect(name)
                .get_arguments()
                .map(|argument| argument.get_id().to_string())
                .collect()
        };
        assert_eq!(flags("mcp"), ["tool", "anywhere"]);
        assert_eq!(flags("work"), ["tool"]);
        // The two that name one end it.
        assert_eq!(flags("logout"), ["here", "connection"]);
        assert_eq!(flags("attached"), ["start_over"]);
        for (line, tool) in [
            ("oort mcp", None),
            ("oort mcp --tool claude_code", Some(Tool::ClaudeCode)),
        ] {
            match Cli::try_parse_from(line.split(' ')).expect(line).command {
                Some(Command::Mcp(args)) => assert_eq!((args.tool, args.anywhere), (tool, false)),
                other => panic!("{line}: {other:?}"),
            }
        }
        for line in ["oort work --tool codex list", "oort work list --tool codex"] {
            match Cli::try_parse_from(line.split(' ')).expect(line).command {
                Some(Command::Work(args)) => assert_eq!(args.tool, Some(Tool::Codex), "{line}"),
                other => panic!("{line}: {other:?}"),
            }
        }
    }

    fn walk_subcommands<'a>(command: &'a clap::Command, out: &mut Vec<&'a clap::Command>) {
        for subcommand in command.get_subcommands() {
            out.push(subcommand);
            walk_subcommands(subcommand, out);
        }
    }

    #[test]
    fn no_flag_turns_certificate_checking_off_or_points_the_credential_elsewhere() {
        // ADR-0216 D10 「전송 규칙」: TLS 검증을 끄는 플래그가 없다. Every flag of every command
        // (and the global ones) is looked at by name, so adding one needs this list to be read.
        let command = Cli::command();
        let mut names: Vec<String> = command
            .get_arguments()
            .map(|argument| argument.get_id().to_string())
            .collect();
        let mut all = Vec::new();
        walk_subcommands(&command, &mut all);
        for subcommand in all {
            names.extend(
                subcommand
                    .get_arguments()
                    .map(|argument| argument.get_id().to_string()),
            );
        }
        for name in names {
            for forbidden in [
                "insecure", "tls", "ssl", "cert", "verify", "danger", "skip", "proxy", "redirect",
            ] {
                assert!(
                    !name.contains(forbidden),
                    "`--{name}` looks like a transport escape hatch"
                );
            }
        }
    }

    #[test]
    fn no_argument_of_any_command_can_carry_a_token() {
        let command = Cli::command();
        let mut all = Vec::new();
        walk_subcommands(&command, &mut all);
        for subcommand in all {
            for argument in subcommand.get_arguments() {
                let id = argument.get_id().as_str();
                assert!(
                    (!id.contains("token") || id == "with_token") && !id.contains("secret"),
                    "`oort {} --{id}`: a secret must not travel in argv",
                    subcommand.get_name()
                );
            }
        }
        // and `--with-token` is a switch, not an option that takes a value
        let login = command.find_subcommand("login").expect("login");
        let with_token = login
            .get_arguments()
            .find(|argument| argument.get_id() == "with_token")
            .expect("--with-token");
        assert!(!with_token.get_action().takes_values());
    }

    #[test]
    fn mark_read_has_no_read_all_flag_and_dm_open_sends_no_text() {
        let command = Cli::command();
        let mark_read = command.find_subcommand("mark-read").expect("mark-read");
        for arg in mark_read.get_arguments() {
            let id = arg.get_id().as_str();
            assert!(!id.contains("all"), "mark-read must not accept `--{id}`");
        }
        assert!(Cli::try_parse_from(["oort", "mark-read", "--all"]).is_err());

        let dm = command.find_subcommand("dm").expect("dm");
        let open = dm.find_subcommand("open").expect("dm open");
        let ids: Vec<&str> = open
            .get_arguments()
            .map(|arg| arg.get_id().as_str())
            .collect();
        assert_eq!(ids, ["member"]);

        let work = command.find_subcommand("work").expect("work");
        let get = work.find_subcommand("get").expect("work get");
        let get_ids: Vec<&str> = get
            .get_arguments()
            .map(|arg| arg.get_id().as_str())
            .collect();
        assert_eq!(get_ids, ["number"]);

        let create = work.find_subcommand("create").expect("work create");
        let c_ids: Vec<&str> = create
            .get_arguments()
            .map(|a| a.get_id().as_str())
            .collect();
        assert_eq!(c_ids, ["channel", "title", "client_request_id"]);
        for bad in ["--assignee", "--requested-by", "--on-behalf-of", "--number"] {
            assert!(Cli::try_parse_from(["oort", "work", "create", "#g", "t", bad, "1"]).is_err());
        }
        // Taking over names its item; a return names both the stage and the reason.
        assert!(Cli::try_parse_from(["oort", "work", "take", "--takeover"]).is_err());
        assert!(Cli::try_parse_from(["oort", "work", "take", "3", "--takeover"]).is_ok());
        let held = ["oort", "work", "hand-off", "3"];
        for (more, ok) in [
            (vec!["--done", "끝"], true),
            (vec!["--return-to", "a", "--reason", "b"], true),
            (vec!["--return-to", "a"], false),
            (vec!["--reason", "b"], false),
        ] {
            let line = held.iter().copied().chain(more.iter().copied());
            assert_eq!(Cli::try_parse_from(line).is_ok(), ok, "{more:?}");
        }

        // ADR-0222 증보 K5: the same three as the tools, and nothing that names a person, an origin
        // or a state.
        for (name, expected) in [
            ("start", &["number", "client_request_id"][..]),
            ("report", &["number", "text", "client_request_id"][..]),
            ("link", &["number", "url", "client_request_id"][..]),
        ] {
            let command = work.find_subcommand(name).expect(name);
            let ids: Vec<&str> = command
                .get_arguments()
                .map(|a| a.get_id().as_str())
                .collect();
            assert_eq!(ids, expected, "work {name}");
        }
    }
}
