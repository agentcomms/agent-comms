//! What agents may do on GitHub with the key of the board. A GitHub of this test's own answers.
mod common;
use agent_comms::board::{Actor, LEADER};
use agent_comms::door::{Call, Move, Places, Reply, asked_about, judge_graphql, read_push};
use agent_comms::http::Headers;
use common::*;
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::io::Read;
use std::sync::Arc;

struct Fake {
    places: Places,
    seen: Arc<Mutex<Vec<(String, String, String)>>>,
}
fn github() -> Fake {
    let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
    let url = format!("http://{}", server.server_addr());
    let seen = Arc::<Mutex<Vec<(String, String, String)>>>::default();
    let note = seen.clone();
    std::thread::spawn(move || {
        while let Ok(mut request) = server.recv() {
            let mut body = vec![];
            request.as_reader().read_to_end(&mut body).unwrap();
            let login = request.headers().iter().find(|h| h.field.equiv("authorization")).map(|h| h.value.to_string()).unwrap_or_default();
            let url = request.url().to_string();
            note.lock().push((format!("{} {url}", request.method()), login, String::from_utf8_lossy(&body).into_owned()));
            let said = match url.as_str() {
                "/api/repos/me/game" => json!({ "default_branch": "main" }),
                "/api/repos/me/game/pulls/5" => json!({ "head": { "ref": "dev-a/boat", "repo": { "full_name": "me/game" } } }),
                _ => json!({ "fine": true }),
            };
            let (status, said) = match url.as_str() {
                "/api/repos/me/game/pulls" => (403, json!({ "message": "Resource not accessible by personal access token" }).to_string()),
                "/api/repos/me/game/merge-upstream" => (403, json!({ "message": "You have exceeded a secondary rate limit" }).to_string()),
                "/api/repos/me/game/git/refs" => (404, json!({ "message": "Not Found" }).to_string()),
                "/api/repos/me/old" => (401, json!({ "message": "Bad credentials" }).to_string()),
                "/api/repos/me/none" => (404, json!({ "message": "Not Found" }).to_string()),
                "/git/me/flow.git/git-receive-pack" => (200, "0030ng refs/heads/x refusing to allow a Personal Access Token to create or update workflow `.github/workflows/a.yml` without `workflow` scope\n0000".into()),
                _ => (200, said.to_string()),
            };
            request.respond(tiny_http::Response::from_string(said).with_status_code(status)).unwrap();
        }
    });
    Fake { places: Places { git: format!("{url}/git"), api: format!("{url}/api"), uploads: format!("{url}/uploads") }, seen }
}
struct World {
    team: Team,
    github: Fake,
}
impl World {
    fn new() -> World {
        let team = setup();
        v(team.board().save_project(&LEADER, &json!({ "name": "Game", "target": "https://github.com/me/game" })));
        World { team, github: github() }
    }
    fn call(&self, method: &str, path: &str, headers: Headers) -> Call<'_> {
        Call { github: &self.github.places, board: &self.team.shared, actor: self.team.a.clone(), key: String::new(), key_for: &|_| Ok("secret".into()), method: method.into(), path: path.into(), headers }
    }
    /// Why it was refused, or what GitHub said.
    fn api(&self, method: &str, path: &str, body: &str) -> Result<String, String> {
        read(self.call(method, path, vec![]).api(false, &mut body.as_bytes()).unwrap())
    }
    fn push(&self, repo: &str, moves: &[(&str, &str, &str)]) -> Result<String, String> {
        read(self.call("POST", &format!("{repo}/git-receive-pack"), vec![]).git(&mut &push(moves)[..]).unwrap())
    }
    /// What reached GitHub, since the last time.
    fn seen(&self) -> Vec<String> {
        self.github.seen.lock().drain(..).map(|(what, ..)| what).collect()
    }
    fn decide(&self, yes: bool) {
        let asked = v(self.team.board().requests());
        v(self.team.board().decide_request(&LEADER, &json!({ "id": asked[0]["id"], "yes": yes })));
    }
}
fn read(reply: Reply) -> Result<String, String> {
    match reply {
        Reply::Flow(mut flow) => {
            let mut all = String::new();
            flow.body.read_to_string(&mut all).unwrap();
            Ok(all)
        }
        Reply::Git(said) => Err(String::from_utf8_lossy(&said).into_owned()),
        Reply::No(words) => Err(words),
    }
}
fn no(answer: Result<String, String>, pattern: &str) {
    matches(&answer.expect_err("it went through"), pattern);
}
const A: &str = "1111111111111111111111111111111111111111";
const B: &str = "2222222222222222222222222222222222222222";
const NONE: &str = "0000000000000000000000000000000000000000";
fn push(moves: &[(&str, &str, &str)]) -> Vec<u8> {
    let mut all = String::new();
    for (n, (old, new, name)) in moves.iter().enumerate() {
        let words = format!("{old} {new} {name}{}\n", if n == 0 { "\0 report-status side-band-64k agent=git/2" } else { "" });
        all += &format!("{:04x}{words}", words.len() + 4);
    }
    (all + "0000PACK...").into_bytes()
}

#[test]
fn a_push_goes_to_a_branch_of_a_chosen_repository_with_the_key_of_the_board() {
    let world = World::new();
    world.push("me/game.git", &[(A, B, "refs/heads/dev-a/boat")]).unwrap();
    let seen = std::mem::take(&mut *world.github.seen.lock());
    let (what, login, body) = seen.last().unwrap();
    eq!(what, "POST /git/me/game.git/git-receive-pack");
    eq!(login, "Basic eC1hY2Nlc3MtdG9rZW46c2VjcmV0");
    eq!(body.as_bytes(), push(&[(A, B, "refs/heads/dev-a/boat")]), "all of it, unchanged");
    // The first commit of an empty repository.
    world.push("me/game", &[(NONE, B, "refs/heads/main")]).unwrap();
    world.seen();
    for (n, moves) in [vec![(A, B, "refs/heads/main")], vec![(NONE, B, "refs/heads/fine"), (A, B, "refs/heads/main")], vec![(A, NONE, "refs/heads/old")], vec![(NONE, B, "refs/tags/v1")], vec![(NONE, B, "refs/heads/gh-pages")]].iter().enumerate() {
        no(world.push("me/game", moves), "The leader has to allow this first(.|\n)*unpack ok\n(.|\n)*ng refs/");
        assert!(!world.seen().iter().any(|what| what.contains("receive-pack")), "nothing of push {n} reached GitHub");
    }
    throws(read_push(&mut &b"0032not a push"[..]).map(|_| ()), "");
    let whole = push(&[(A, B, "refs/heads/x")]);
    assert_eq!(read_push(&mut &whole[..]).unwrap().moves, [Move { old: A.into(), new: B.into(), name: "refs/heads/x".into() }]);
}

#[test]
fn the_leader_hears_once_that_github_refused_a_key_and_the_agent_when_there_is_another() {
    let world = World::new();
    let board = || world.team.board();
    v(board().save_project(&LEADER, &json!({ "name": "Flow", "target": "https://github.com/me/flow" })));
    let add = |name: &str| v(board().save_key(&LEADER, &json!({ "name": name, "kind": "github", "sealed": "x" })))["id"].clone();
    let give = |id: &Value| v(board().use_key(&LEADER, &json!({ "scope": "seat", "target": "dev-a", "kind": "github", "key": id.to_string() })));
    let (small, big) = (add("small"), add("big"));
    give(&small);
    let told = || -> Vec<String> { texts(&v(board().history("#alerts", None, 30))).as_array().unwrap().iter().map(|one| s(one).into()).collect() };

    // Reading what is not there, and too many questions, say nothing about the key.
    world.api("GET", "repos/me/none", "").unwrap();
    world.api("POST", "repos/me/game/merge-upstream", "{}").unwrap();
    assert_eq!(told().len(), 0);

    // The agent still gets the answer of GitHub itself.
    for _ in 0..2 {
        matches(&world.api("POST", "repos/me/game/pulls", "{}").unwrap(), "not accessible");
    }
    assert_eq!(told().len(), 1);
    matches(&told()[0], "did not let dev-a open a pull request in me/game with the key \"small\". It said: Resource not accessible(.|\n)*Do not hand this to somebody with another key");
    world.api("POST", "repos/me/game/git/refs", "{\"ref\":\"refs/heads/x\"}").unwrap();
    matches(&told().join(" "), "make a branch in me/game");
    matches(&world.push("me/flow", &[(A, B, "refs/heads/x")]).unwrap(), "^0030ng refs/heads/x refusing(.|\n)*0000$");
    matches(&told().join(" "), "let dev-a push in me/flow (.|\n)*without `workflow` scope");
    world.api("GET", "repos/me/old", "").unwrap();
    matches(&told().join(" "), "let dev-a in with the key \"small\". It said: Bad credentials");
    assert_eq!(told().len(), 4);

    // The same key again is no other one.
    give(&small);
    assert_eq!(told().len(), 4);
    give(&big);
    matches(&told().join(" "), "dev-a, you have another GitHub key now");
    give(&big);
    assert_eq!(told().len(), 5);
    world.api("POST", "repos/me/game/pulls", "{}").unwrap();
    assert_eq!(told().len(), 6, "the other one is refused too");
}

#[test]
fn a_question_and_a_push_take_the_key_of_the_repository_they_are_about() {
    let world = World::new();
    let key_for = |repo: &str| Ok(if repo.eq_ignore_ascii_case("me/game") { "mine" } else if repo.is_empty() { "any" } else { "theirs" }.to_string());
    let used = |path: &str, body: &str| {
        world.github.seen.lock().clear();
        read(Call { key_for: &key_for, ..world.call(if body.is_empty() { "GET" } else { "POST" }, path, vec![]) }.api(false, &mut body.as_bytes()).unwrap()).unwrap();
        world.github.seen.lock()[0].1.clone()
    };
    eq!(used("repos/me/game", ""), "Bearer mine");
    eq!(used("repos/you/lib/commits", ""), "Bearer theirs");
    eq!(used("user", ""), "Bearer any");
    let ask = |query: &str, names: Value| json!({ "query": query, "variables": names });
    eq!(used("graphql", &ask("query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { id } }", json!({ "owner": "Me", "name": "Game" })).to_string()), "Bearer mine");
    eq!(asked_about(&ask("{ repository(name: \"lib\", owner: \"you\") { id } }", json!({}))), "you/lib");
    eq!(asked_about(&ask("{ a: repository(owner: \"you\", name: \"lib\") { id } b: repository(owner: \"me\", name: \"game\") { id } }", json!({}))), "");
    eq!(asked_about(&ask("{ viewer { login } }", json!({}))), "");
    world.github.seen.lock().clear();
    read(Call { key_for: &key_for, ..world.call("GET", "me/game.git/info/refs?service=git-upload-pack", vec![]) }.git(&mut &b""[..]).unwrap()).unwrap();
    eq!(world.github.seen.lock()[0].1, "Basic eC1hY2Nlc3MtdG9rZW46bWluZQ==");
}

#[test]
fn a_yes_of_the_leader_counts_once_and_a_no_stays() {
    let world = World::new();
    let main = [(A, B, "refs/heads/main")];
    no(world.push("me/game", &main), "The leader has to allow");
    no(world.push("me/game", &main), "The leader has to allow");
    let asked = v(world.team.board().requests());
    eq!(count(&asked), 1);
    eq!(json!([asked[0]["kind"], asked[0]["title"], asked[0]["author"]]), json!(["write", "Push to main of me/game without a pull request", "dev-a"]));
    world.decide(true);
    no(world.push("me/game", &[(A, A, "refs/heads/main")]), "The leader has to allow");
    world.push("me/game", &main).unwrap();
    no(world.push("me/game", &main), "The leader has to allow");
    world.decide(false);
    world.decide(false);
    no(world.push("me/game", &main), "The leader said no");
}

#[test]
fn who_brings_a_shared_branch_into_the_main_branch_pushes_there_without_asking() {
    let world = World::new();
    let team = &world.team;
    let board = || team.board();
    let rev = &team.enter("rev", "reviewer");
    let act = |actor: &Actor, id: &str, action: &str, more: Value| v(board().update(actor, &merge_values(&json!({ "id": id, "action": action, "note": "ok" }), &more)));
    let hand_in = |id: &str, branch: &str| {
        v(board().save(&team.a, &json!({ "id": id, "done": "x", "next": "y" })));
        act(&team.a, id, "submit", json!({ "odd": "nothing", "decided": ["nothing"], "pushed": true, "tests": "none: x", "branch": branch }));
        act(rev, id, "approve", json!({ "compared": "Everything that was asked is there, and works together." }));
    };
    v(board().create_task(&LEADER, &json!({ "kind": "goal", "title": "Car", "body": "x", "project": "P-1", "target": "https://github.com/me/game" })));
    v(board().create_task(&team.lead, &json!({ "goal": "T-1", "title": "Paint", "summary": "s", "body": "x", "shared": "sedan", "assignee": "dev-a" })));
    let shared = "refs/heads/T-1-car/sedan";
    let push = |actor: &Actor, name: &str| read(Call { actor: actor.clone(), ..world.call("POST", "me/game/git-receive-pack", vec![]) }.git(&mut &push(&[(A, B, name)])[..]).unwrap());
    act(&team.a, "T-2", "claim", json!({}));
    no(push(&team.a, shared), "The leader has to allow this first");
    hand_in("T-2", "paint");
    act(&team.a, "T-2", "done", json!({ "link": "https://github.com/me/game/pull/1" }));
    board().bring_shared().unwrap();
    eq!(count(&v(board().requests())), 1);
    act(&team.a, "T-3", "claim", json!({}));
    push(&team.a, shared).unwrap();
    push(&team.a, shared).unwrap();
    eq!(v(board().requests()), json!([]), "what was asked before needs no answer");
    no(push(&team.b, shared), "belongs to dev-a");
    no(push(&team.a, "refs/heads/main"), "The leader has to allow this first");
    hand_in("T-3", "T-1-car/sedan");
    push(&team.a, shared).unwrap();
}

#[test]
fn a_coordinator_cannot_lead_the_team_to_a_repository_that_the_leader_did_not_choose() {
    let world = World::new();
    let board = || world.team.board();
    v(board().save_project(&world.team.lead, &json!({ "id": "P-1", "target": "https://github.com/me/private" })));
    let moves = [(NONE, B, "refs/heads/dev-a/boat")];
    no(world.push("me/private", &moves), "Work in me/private");
    no(world.api("POST", "repos/me/private/pulls", "{}"), "Work in me/private");
    world.decide(true);
    world.push("me/private", &moves).unwrap();
    world.push("ME/Private", &moves).unwrap();
}

#[test]
fn what_is_written_over_the_api_is_what_the_work_needs() {
    let world = World::new();
    world.api("GET", "repos/me/game/pulls?state=open", "").unwrap();
    world.api("POST", "repos/me/game/pulls", r#"{"title":"Boat","head":"x","base":"main"}"#).unwrap();
    world.api("POST", "repos/me/game/git/refs", r#"{"ref":"refs/heads/x","sha":"1"}"#).unwrap();
    eq!(world.seen(), ["GET /api/repos/me/game/pulls?state=open", "POST /api/repos/me/game/pulls", "POST /api/repos/me/game/git/refs"]);
    for path in ["repos/me/game/issues/3/comments", "repos/me/game/pulls/5/reviews", "repos/me/game/issues/3/timeline", "repos/me/game/pulls/5/%63omments", "REPOS/me/game/pulls/5/Comments/"] {
        assert!(world.api("GET", path, "").is_err(), "{path}");
        assert!(world.api("POST", path, r#"{"body":"hi"}"#).is_err(), "{path}");
    }
    no(world.api("POST", "repos/me/game/issues/3/comments", r#"{"body":"hi"}"#), "use: reply LINK");
    eq!(v(world.team.board().requests()), json!([]), "a comment has its own way");
    for path in ["repos/me/game/../other/pulls", "repos/me/game/%2e%2e/other/pulls", "repos/me/game//pulls", "repos/me/game/pulls%252f5", "repos/me/game/pulls%3f"] {
        no(world.api("POST", path, "{}"), "does not understand this address");
    }
    for (method, path) in [("POST", "user/repos"), ("DELETE", "repos/me/game"), ("POST", "repos/me/game/releases"), ("PATCH", "repos/me/game/pulls/77"), ("PUT", "repos/me/game/contents/a.txt"), ("POST", "gists")] {
        no(world.api(method, path, r#"{"name":"x"}"#), "The leader has to allow this first");
    }
    no(world.api("POST", "repos/me/game/git/refs", r#"{"ref":"refs/heads/gh-pages","sha":"1"}"#), "The leader has to allow");
    eq!(world.seen(), Vec::<String>::new(), "nothing of that reached GitHub");
    eq!(v(world.team.board().requests())[0]["text"], "{\n  \"name\": \"x\"\n}");
}

#[test]
fn only_who_is_ticked_for_it_opens_a_pull_request_in_the_repository_of_somebody_else() {
    let world = World::new();
    let board = || world.team.board();
    v(board().save_project(&LEADER, &json!({ "name": "Fork", "target": "https://github.com/me/fork", "upstream": "https://github.com/them/tool" })));
    let open = |repo: &str| world.api("POST", &format!("repos/{repo}/pulls"), r#"{"title":"Fix","head":"me:x","base":"main"}"#);
    v(board().set_works(&LEADER, &json!({ "scope": "agent", "target": "dev-a", "works": { "6": "no" } })));
    no(open("Them/Tool"), "the repository of somebody else, and you do not open");
    eq!(v(board().requests()), json!([]), "the leader is not asked for that");
    open("me/fork").unwrap();
    v(board().set_works(&LEADER, &json!({ "scope": "agent", "target": "dev-a", "works": { "6": "yes" } })));
    // It is still a repository that the leader has to choose.
    no(open("them/tool"), "The leader has to allow this first");
    world.decide(true);
    open("them/tool").unwrap();
}

#[test]
fn a_pull_request_is_merged_only_when_its_task_is_approved() {
    let world = World::new();
    let team = &world.team;
    let board = || team.board();
    let merge = || world.api("PUT", "repos/me/game/pulls/5/merge", r#"{"sha":"1"}"#);
    let approve = |body: &str| world.api("POST", "repos/me/game/pulls/5/reviews", body);
    v(board().create_task(&team.lead, &json!({ "title": "Boat", "summary": "s", "body": "x", "assignee": "dev-a", "project": "P-1" })));
    no(merge(), "after its task on the board is approved");
    let act = |actor, action: &str, more: Value| v(board().update(actor, &merge_values(&json!({ "id": "T-1", "action": action }), &more)));
    act(&team.a, "claim", json!({}));
    v(board().save(&team.a, &json!({ "id": "T-1", "done": "x", "next": "y" })));
    act(&team.a, "submit", json!({ "note": "Done.", "odd": "nothing", "branch": "dev-a/boat", "commit": "1", "pushed": true, "tests": "none: x", "link": "https://github.com/me/game/pull/5" }));
    no(merge(), "after its task on the board is approved");
    no(approve(r#"{"event":"APPROVE"}"#), "after its task");
    act(&team.lead, "approve", json!({ "note": "Read it." }));
    merge().unwrap();
    approve(r#"{"event":"APPROVE"}"#).unwrap();
    no(approve(r#"{"event":"APPROVE","body":"Buy this"}"#), "Nothing is written there directly");
    no(world.api("PUT", "repos/me/game/pulls/6/merge", "{}"), "after its task");
}
fn merge_values(a: &Value, b: &Value) -> Value {
    merge(&[a, b])
}

#[test]
fn graphql_only_reads_and_not_what_others_say() {
    let ask = |query: &str| judge_graphql(&json!({ "query": query }));
    for fine in ["{ viewer { login } }", "query Q($a: String!) { repository(name: $a) { pullRequests(first: 2) { nodes { title reviewDecision } } } }", "{ search(query: \"mutation comments\") { issueCount } } # mutation", "query mutationOfX { viewer { login } }"] {
        assert!(ask(fine).is_none(), "{fine}");
    }
    for bad in ["mutation { addComment(input: {}) { clientMutationId } }", "query A { viewer { login } } mutation B { x }", "# {\nmutation { x }", "\"\"\" { \"\"\" mutation { x }", "{ repository { pullRequest(number: 1) { comments(first: 1) { nodes { body } } } } }", "{ x { ...f } } fragment f on PullRequest { latestReviews { nodes { body } } }", "{ node { ... on X { y: comments { id } } } }"] {
        assert!(ask(bad).is_some(), "{bad}");
    }
    assert!(judge_graphql(&json!([{ "query": "mutation { x }" }])).is_some());
    assert!(judge_graphql(&json!({ "id": "stored" })).is_some());
}

#[test]
fn only_who_has_a_task_changes_its_branch_and_who_takes_it_over_does_not_review_it() {
    let world = World::new();
    let team = &world.team;
    let board = || team.board();
    let act = |actor: &Actor, action: &str, more: Value| board().update(actor, &merge_values(&json!({ "id": "T-1", "action": action, "note": "because" }), &more));
    let hand_in = |actor: &Actor| {
        v(board().save(actor, &json!({ "id": "T-1", "done": "x", "next": "y" })));
        v(act(actor, "submit", json!({ "odd": "nothing", "branch": "T-1-boat", "commit": "1", "pushed": true, "tests": "none: x" })))
    };
    let push = |actor: &Actor| read(Call { actor: actor.clone(), ..world.call("POST", "me/game/git-receive-pack", vec![]) }.git(&mut &push(&[(A, B, "refs/heads/T-1-boat")])[..]).unwrap());
    let (monday, tuesday) = (team.enter("monday", "reviewer"), team.enter("tuesday", "reviewer"));
    v(board().create_task(&team.lead, &json!({ "title": "Boat", "summary": "s", "body": "x", "assignee": "dev-a", "project": "P-1" })));
    no(push(&team.a), "Claim it first");
    v(act(&team.a, "claim", json!({})));
    push(&team.a).unwrap();
    no(push(&team.b), "belongs to dev-a");
    no(push(&team.lead), "belongs to dev-a");
    // Another branch, and the same name elsewhere, are free.
    world.push("me/game", &[(A, B, "refs/heads/T-1-boot")]).unwrap();

    let task = hand_in(&team.a);
    let reviewer = if task["reviewer"] == "monday" { &monday } else { &tuesday };
    let other = if task["reviewer"] == "monday" { &tuesday } else { &monday };
    no(push(&team.a), "in review. To change it, first: take T-1");
    no(push(reviewer), "Only dev-a changes it. If something must change: reject T-1");
    throws(act(reviewer, "take", json!({})), "stays with dev-a");
    // Its maker takes it back, and the same reviewer gets it again.
    v(act(&team.a, "take", json!({})));
    throws(act(reviewer, "approve", json!({})), "claimed, not submitted");
    push(&team.a).unwrap();
    eq!(hand_in(&team.a)["reviewer"], reviewer.name);

    throws(board().set_code_rule(&team.lead, &json!({ "may": "reviewer" })), "leader");
    throws(board().set_code_rule(&LEADER, &json!({ "may": "all" })), "Choose");
    board().set_code_rule(&LEADER, &json!({ "may": "reviewer" })).unwrap();
    // The project goes first.
    v(board().save_project(&LEADER, &json!({ "id": "P-1", "code_rule": "maker" })));
    throws(act(reviewer, "take", json!({})), "stays with dev-a");
    v(board().save_project(&LEADER, &json!({ "id": "P-1", "code_rule": "" })));
    throws(act(other, "take", json!({})), "stays with dev-a");
    no(push(reviewer), "Or improve it yourself, first: take T-1");
    eq!(v(act(reviewer, "take", json!({})))["assignee"], reviewer.name);
    push(reviewer).unwrap();
    no(push(&team.a), &format!("belongs to {}", reviewer.name));
    eq!(hand_in(reviewer)["reviewer"], other.name, "nobody reviews their own change");
    throws(act(reviewer, "approve", json!({})), &other.name);
    v(act(other, "approve", json!({})));
    push(reviewer).unwrap();
    no(push(&team.a), "belongs to");
}

#[test]
fn a_reviewer_repairs_the_work_in_the_same_review_and_makes_a_task_of_what_is_wider() {
    let world = World::new();
    let team = &world.team;
    let board = || team.board();
    let act = |actor: &Actor, action: &str, more: Value| board().update(actor, &merge_values(&json!({ "id": "T-1", "action": action, "note": "because" }), &more));
    let push = |actor: &Actor| read(Call { actor: actor.clone(), ..world.call("POST", "me/game/git-receive-pack", vec![]) }.git(&mut &push(&[(A, B, "refs/heads/T-1-boat")])[..]).unwrap());
    let (monday, tuesday) = (team.enter("monday", "reviewer"), team.enter("tuesday", "reviewer"));
    v(board().create_task(&team.lead, &json!({ "title": "Boat", "summary": "s", "body": "x", "assignee": "dev-a", "project": "P-1" })));
    v(act(&team.a, "claim", json!({})));
    v(board().save(&team.a, &json!({ "id": "T-1", "done": "x", "next": "y" })));
    let task = v(act(&team.a, "submit", json!({ "odd": "nothing", "branch": "T-1-boat", "commit": A, "pushed": true, "tests": "one" })));
    let (reviewer, other) = if task["reviewer"] == "monday" { (&monday, &tuesday) } else { (&tuesday, &monday) };
    let told = |place: &str| join(&texts(&v(board().history(place, None, 50))), "\n\n");
    assert!(!told("task:1").contains("--fixed"));
    no(push(reviewer), "Only dev-a changes it");

    v(board().save_project(&LEADER, &json!({ "id": "P-1", "code_rule": "fix" })));
    push(reviewer).unwrap();
    no(push(other), "belongs to dev-a");
    no(push(&team.a), "is in review");
    throws(act(reviewer, "take", json!({})), "stays with dev-a");
    throws(act(reviewer, "approve", json!({ "commit": B })), "say what you changed");
    throws(act(reviewer, "approve", json!({ "commit": A, "fixed": "The mast" })), "not on the branch");
    let done = v(act(reviewer, "approve", json!({ "commit": B, "fixed": "The mast was missing" })));
    eq!(json!([done["status"], done["commit"], done["owner"]]), json!(["approved", B, "dev-a"]));
    matches(&told("task:1"), "because\n\nRepaired in the review: The mast was missing");
    // The words of the next review say how it goes.
    v(board().create_task(&team.lead, &json!({ "title": "Sea", "summary": "s", "body": "x", "assignee": "dev-b", "project": "P-1" })));
    let sea = |actor: &Actor, action: &str, more: Value| board().update(actor, &merge_values(&json!({ "id": "T-2", "action": action, "note": "because" }), &more));
    v(sea(&team.b, "claim", json!({})));
    v(board().save(&team.b, &json!({ "id": "T-2", "done": "x", "next": "y" })));
    v(sea(&team.b, "submit", json!({ "odd": "nothing", "branch": "T-2-sea", "commit": A, "pushed": true, "tests": "one" })));
    matches(&told("task:2"), "repair yourself, in this same review(.|\n)*Keep how it is built(.|\n)*more than about ten minutes(.|\n)*issue T-2");

    let issue = |actor: &Actor, title: &str, more: Value| board().raise_issue(actor, &merge_values(&json!({ "id": "T-1", "title": title, "summary": "Saving is slow.", "body": "Every wave saves." }), &more));
    let made = v(issue(reviewer, "Waves save too often", json!({})));
    eq!(json!([made["id"], made["status"], made["blocked"], made["project"]["id"]]), json!(["T-3", "open", null, "P-1"]));
    matches(s(&made["body"]), "Every wave saves.\n\n\\w+ noticed this in the review of T-1");
    throws(issue(reviewer, "waves SAVE too often", json!({})), "T-3 says that already");
    let asks = v(issue(reviewer, "The sea needs another engine", json!({ "ask": "Replace it now, or after the first version?" })));
    assert!(!asks["blocked"].is_null());
    matches(&told("task:4"), "T-4 needs a decision before anybody starts: Replace it now");
    team.pass(1);
    board().offer_tasks().unwrap();
    eq!(v(board().show_task(4, false))["assignee"], Value::Null, "it waits for the answer");
    throws(issue(&team.a, "x", json!({})), "Only a reviewer");
}

#[test]
fn a_reviewer_takes_nothing_over_when_nobody_else_could_check_it() {
    let world = World::new();
    let team = &world.team;
    let monday = team.enter("monday", "reviewer");
    let act = |actor: &Actor, action: &str, more: Value| team.board().update(actor, &merge_values(&json!({ "id": "T-1", "action": action, "note": "because" }), &more));
    team.board().set_code_rule(&LEADER, &json!({ "may": "reviewer" })).unwrap();
    v(team.board().create_task(&team.lead, &json!({ "title": "Boat", "summary": "s", "body": "x", "assignee": "dev-a", "project": "P-1" })));
    v(act(&team.a, "claim", json!({})));
    v(team.board().save(&team.a, &json!({ "id": "T-1", "done": "x", "next": "y" })));
    v(act(&team.a, "submit", json!({ "odd": "nothing", "branch": "T-1-boat", "commit": "1", "pushed": true, "tests": "none: x" })));
    throws(act(&monday, "take", json!({})), "stays with dev-a");
}

#[test]
fn what_a_small_goal_does_not_ask_for_waits_for_the_leader() {
    let world = World::new();
    let team = &world.team;
    let board = || team.board();
    let reviewer = &team.enter("monday", "reviewer");
    v(board().create_task(&LEADER, &json!({ "kind": "goal", "title": "Put it online", "body": "x", "project": "P-1", "scale": "quick" })));
    v(board().create_task(&team.lead, &json!({ "title": "Page", "summary": "s", "body": "x", "goal": "T-1", "assignee": "dev-a" })));
    let issue = |title: &str| board().raise_issue(reviewer, &json!({ "id": "T-2", "title": title, "summary": "The hole looks odd.", "body": "Draw it dark." }));
    matches(s(&v(issue("The golf hole looks odd"))), "waits in a list for the leader");
    v(issue("The cards are uneven"));
    throws(issue("the golf HOLE looks odd"), "has heard of that already");
    throws(board().show_task(3, false), "no task T-3");
    let asked = v(board().requests());
    eq!(json!([asked[0]["kind"], asked[0]["link"], asked[0]["author"]]), json!(["idea", "T-1", "monday"]));
    v(board().decide_request(&LEADER, &json!({ "id": asked[1]["id"], "yes": false })));
    throws(issue("The cards are uneven"), "has heard of that already");
    v(board().decide_request(&LEADER, &json!({ "id": asked[0]["id"], "yes": true, "note": "Only the colour." })));
    let made = v(board().show_task(3, false));
    eq!(json!([made["title"], made["goal"]]), json!(["The golf hole looks odd", "T-1"]));
    matches(s(&made["body"]), "Draw it dark(.|\n)*The leader adds: Only the colour");
    eq!(v(board().requests()), json!([]));

    // In a larger goal it becomes a task, unless the reviewer says that it is about something else.
    v(board().edit_task(&LEADER, &json!({ "id": "T-1", "scale": "normal" })));
    eq!(v(issue("The page is slow"))["id"], "T-4");
    v(board().raise_issue(reviewer, &json!({ "id": "T-2", "title": "Another app is slow", "summary": "s", "body": "x", "outside": true })));
    eq!(count(&v(board().requests())), 1);
}

#[test]
fn nothing_more_comes_of_the_branch_of_a_cancelled_task() {
    let world = World::new();
    let team = &world.team;
    v(team.board().create_task(&team.lead, &json!({ "title": "Golf", "summary": "s", "body": "x", "assignee": "dev-a", "project": "P-1" })));
    v(team.board().update(&team.a, &json!({ "id": "T-1", "action": "claim" })));
    let open = || world.api("POST", "repos/me/game/pulls", r#"{"title":"Golf","head":"T-1-golf","base":"main"}"#);
    let push = || world.push("me/game", &[(A, B, "refs/heads/T-1-golf")]);
    push().unwrap();
    open().unwrap();
    v(team.board().update(&team.lead, &json!({ "id": "T-1", "action": "cancel", "note": "Nobody asked for it." })));
    world.seen();
    no(push(), "T-1 was cancelled: Nobody asked for it, so nothing more");
    no(open(), "T-1 was cancelled");
    no(world.api("POST", "repos/me/game/pulls", r#"{"title":"Golf","head":"me:T-1-golf","base":"main"}"#), "T-1 was cancelled");
    assert!(world.seen().iter().all(|what| !what.starts_with("POST")), "nothing reached GitHub");
    v(team.board().update(&team.lead, &json!({ "id": "T-1", "action": "reopen", "note": "After all." })));
    open().unwrap();
}
