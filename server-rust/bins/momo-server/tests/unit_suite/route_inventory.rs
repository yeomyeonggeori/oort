//! Compare every production .route site on disk with the routers actually composed by
//! build_app, then with the reviewed inventory. This is deliberately a small subset of
//! Axum syntax: add a positive and a negative fixture when introducing a new mount form.

use quote::ToTokens;
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::sync::OnceLock;
use syn::visit::{self, Visit};
use syn::{Expr, Item, Stmt};

#[derive(Debug, PartialEq, Eq)]
pub(super) struct Route {
    pub method: String,
    pub path: String,
    pub handler: String,
    group: Vec<String>,
    pub layers: Vec<String>,
}

fn compact(node: &impl ToTokens) -> String {
    node.to_token_stream().to_string().replace(' ', "")
}

fn template(expr: &Expr) -> String {
    if let Expr::Lit(lit) = expr {
        if let syn::Lit::Str(path) = &lit.lit {
            return path.value();
        }
    }
    match compact(expr).as_str() {
        "routes::human_mcp::ROUTE" => momo_server::routes::human_mcp::ROUTE,
        "routes::metrics::METRICS_PATH" => momo_server::routes::metrics::METRICS_PATH,
        "momo_expressions::media::RENDITION_TABLE_STATUS_PATH" => {
            momo_expressions::media::RENDITION_TABLE_STATUS_PATH
        }
        other => panic!("unknown route path: {other}"),
    }
    .to_owned()
}

fn layer(expr: &Expr) -> String {
    let Expr::Call(call) = expr else {
        panic!("unknown layer: {}", compact(expr))
    };
    match compact(&call.func).as_str() {
        "member_write" => compact(expr),
        "axum::middleware::from_fn" | "axum::middleware::from_fn_with_state" => {
            compact(call.args.last().unwrap())
        }
        other => panic!("unknown route layer: {other}"),
    }
}

// A method layer wraps only verbs already in this chain. A merged MethodRouter
// has its own layers, e.g. the developer gate on GET but not PATCH of a work item.
fn methods(expr: &Expr, path: &str) -> Vec<Route> {
    let (mut rows, name, arg) = match expr {
        Expr::Call(c) => (vec![], compact(&c.func), &c.args[0]),
        Expr::MethodCall(c) => (methods(&c.receiver, path), c.method.to_string(), &c.args[0]),
        _ => panic!("unsupported method router at {path}"),
    };
    let name = name.strip_prefix("axum::routing::").unwrap_or(&name);
    match name {
        "get" | "post" | "head" | "put" | "patch" | "delete" | "options" | "trace" => {
            rows.push(Route {
                path: path.to_owned(),
                method: name.to_uppercase(),
                handler: compact(arg),
                group: vec![],
                layers: vec![],
            });
        }
        "merge" => rows.extend(methods(arg, path)),
        "route_layer" => {
            for row in &mut rows {
                row.layers.push(layer(arg));
            }
        }
        "layer" if compact(arg).starts_with("axum::extract::DefaultBodyLimit::max(") => {}
        _ => panic!("unsupported method {name} at {path}"),
    }
    rows
}

type Files = BTreeMap<String, syn::File>;
type Bindings = BTreeMap<String, Vec<Route>>;

// Follow values to the return expression, not just references to module names.
// A declared but unused helper, or a router built and never merged, contributes nothing.
fn router(files: &Files, module: &str, expr: &Expr, vars: &mut Bindings) -> Option<Vec<Route>> {
    match expr {
        Expr::Path(_) => vars.remove(&compact(expr)),
        Expr::Call(c) => {
            let name = compact(&c.func);
            if name == "Router::new" {
                return Some(vec![]);
            }
            let full = name.strip_prefix("crate::").map_or_else(
                || {
                    if module.is_empty() {
                        name.clone()
                    } else {
                        format!("{module}::{name}")
                    }
                },
                str::to_owned,
            );
            let (owner, function) = full.rsplit_once("::").unwrap_or(("", &full));
            let f = files.get(owner)?.items.iter().find_map(|item| match item {
                Item::Fn(f)
                    if f.sig.ident == function && compact(&f.sig.output).contains("Router") =>
                {
                    Some(f)
                }
                _ => None,
            })?;
            let mut locals = Bindings::new();
            for (input, arg) in f.sig.inputs.iter().zip(&c.args) {
                if let syn::FnArg::Typed(param) = input {
                    if compact(&param.ty).contains("Router") {
                        locals.insert(
                            compact(&param.pat),
                            router(files, module, arg, vars).unwrap(),
                        );
                    }
                }
            }
            block(files, owner, &f.block, &mut locals)
        }
        Expr::MethodCall(c) => {
            let mut rows = router(files, module, &c.receiver, vars)?;
            match c.method.to_string().as_str() {
                "route" => rows.extend(methods(&c.args[1], &template(&c.args[0]))),
                "merge" => {
                    rows.extend(router(files, module, &c.args[0], vars).expect("unresolved merge"))
                }
                "route_layer" => {
                    let gate = layer(&c.args[0]);
                    for row in &mut rows {
                        row.group.push(gate.clone());
                    }
                }
                "with_state" => {}
                "layer"
                    if matches!(
                        layer(&c.args[0]).as_str(),
                        "cors::allowlist"
                            | "routes::metrics::count_http"
                            | "unstored::unless_the_route_chose"
                    ) => {}
                other => panic!("unsupported router operation: {other}"),
            }
            Some(rows)
        }
        // Inventory includes all opt-in mounts. The disabled branch must return the
        // same router unchanged, as in the attachment list and status switches.
        Expr::If(branch) => {
            let (_, fallback) = branch.else_branch.as_ref()?;
            let Expr::Block(other) = &**fallback else {
                panic!("unsupported router branch")
            };
            let [Stmt::Expr(var, None)] = &other.block.stmts[..] else {
                panic!("unsupported fallback")
            };
            let key = compact(var);
            assert!(vars.contains_key(&key), "unknown fallback {key}");
            let rows = block(files, module, &branch.then_branch, vars);
            assert!(!vars.contains_key(&key), "disconnected branch {key}");
            rows
        }
        _ => None,
    }
}

fn block(
    files: &Files,
    module: &str,
    body: &syn::Block,
    vars: &mut Bindings,
) -> Option<Vec<Route>> {
    for stmt in &body.stmts {
        match stmt {
            Stmt::Local(local) => {
                if let Some(init) = &local.init {
                    if let Some(rows) = router(files, module, &init.expr, vars) {
                        vars.insert(compact(&local.pat), rows);
                    }
                }
            }
            Stmt::Expr(expr, None) => return router(files, module, expr, vars),
            _ => {}
        }
    }
    None
}

#[derive(Default)]
struct Sites(BTreeSet<String>);

impl<'ast> Visit<'ast> for Sites {
    fn visit_item_mod(&mut self, item: &'ast syn::ItemMod) {
        if !item
            .attrs
            .iter()
            .any(|attr| compact(attr) == "#[cfg(test)]")
        {
            visit::visit_item_mod(self, item);
        }
    }

    fn visit_expr_method_call(&mut self, call: &'ast syn::ExprMethodCall) {
        if call.method == "route" {
            let path = template(&call.args[0]);
            assert!(self.0.insert(path.clone()), "duplicate route path: {path}");
        }
        visit::visit_expr_method_call(self, call);
    }
}

fn declares(file: &syn::File, name: &str) -> bool {
    file.items.iter().any(|item| {
        let Item::Mod(m) = item else { return false };
        m.ident == name
            && m.content.is_none()
            && !m.attrs.iter().any(|attr| {
                let path = attr.path();
                path.is_ident("cfg") || path.is_ident("cfg_attr") || path.is_ident("path")
            })
    })
}

fn scan(files: &Files) -> Vec<Route> {
    let mut sites = Sites::default();
    for (module, source) in files {
        let before = sites.0.len();
        sites.visit_file(source);
        if sites.0.len() == before {
            continue;
        }
        let mut child = module.as_str();
        while !child.is_empty() {
            let (parent, name) = child.rsplit_once("::").unwrap_or(("", child));
            assert!(
                files.get(parent).is_some_and(|file| declares(file, name)),
                "unconnected route module: {child}"
            );
            child = parent;
        }
    }

    let entry = syn::parse_quote!(build_app());
    let rows = router(files, "", &entry, &mut Bindings::new()).expect("unresolved build_app");
    let mut seen = BTreeSet::new();
    for row in &rows {
        assert!(
            seen.insert((&row.method, &row.path)),
            "duplicate method: {row:?}"
        );
        sites.0.remove(&row.path);
    }
    assert!(sites.0.is_empty(), "unmounted route sites: {:?}", sites.0);
    rows
}

fn read_sources(dir: &Path, module: &str, files: &mut Files, edit: &impl Fn(&mut String)) {
    for entry in std::fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        let stem = path.file_stem().unwrap().to_str().unwrap();
        let name = if module.is_empty() {
            stem.to_owned()
        } else {
            format!("{module}::{stem}")
        };
        if path.is_dir() {
            read_sources(&path, &name, files, edit);
        } else if path.extension().is_some_and(|ext| ext == "rs") {
            let mut src = std::fs::read_to_string(&path).unwrap();
            edit(&mut src);
            let key = match stem {
                "lib" if module.is_empty() => String::new(),
                "mod" => module.to_owned(),
                _ => name,
            };
            let file = syn::parse_file(&src).unwrap_or_else(|e| panic!("{}: {e}", path.display()));
            assert!(
                files.insert(key, file).is_none(),
                "ambiguous module at {path:?}"
            );
        }
    }
}

pub(super) fn scan_with(edit: impl Fn(&mut String) + Send + 'static) -> Vec<Route> {
    // The long chain in build_app exceeds the default test thread stack during AST traversal.
    std::thread::Builder::new()
        .stack_size(16 * 1024 * 1024)
        .spawn(move || {
            let mut files = Files::new();
            read_sources(
                &Path::new(env!("CARGO_MANIFEST_DIR")).join("src"),
                "",
                &mut files,
                &edit,
            );
            scan(&files)
        })
        .unwrap()
        .join()
        .unwrap()
}

pub(super) fn mounted() -> &'static [Route] {
    static ROWS: OnceLock<Vec<Route>> = OnceLock::new();
    ROWS.get_or_init(|| scan_with(|_| {}))
}

fn check_inventory(routes: &[Route], expected: &str) {
    let layers = |names: &[String]| {
        if names.is_empty() {
            "-".to_owned()
        } else {
            names.join("+")
        }
    };
    let mut actual: Vec<_> = routes
        .iter()
        .map(|r| {
            format!(
                "{}\t{}\t{}\t{}\t{}",
                r.method,
                r.path,
                r.handler,
                layers(&r.group),
                layers(&r.layers)
            )
        })
        .collect();
    actual.sort();
    let mut listed = expected.lines().filter(|line| !line.starts_with('#'));
    for row in &actual {
        assert_eq!(
            Some(row.as_str()),
            listed.next(),
            "route inventory mismatch"
        );
    }
    assert_eq!(listed.next(), None, "missing registration");
}

#[test]
fn mounted_methods_paths_handlers_and_groups_match() {
    check_inventory(mounted(), include_str!("../../route_inventory.tsv"));
}

const APP: &str = "mod split; fn build_app() -> Router {
    Router::new().merge(split::mount()).route_layer(axum::middleware::from_fn_with_state(
        state.clone(), auth::require_principal,
    ))
}";
const EXAMPLE: &str = r#".route("/items", get(routes::items::list).post(routes::items::create))"#;
const EXPECTED: &str = "GET\t/items\troutes::items::list\tauth::require_principal\t-\nPOST\t/items\troutes::items::create\tauth::require_principal\t-";

fn split(app: &str, fragment: &str) -> Vec<Route> {
    let helper = format!("pub fn mount() -> Router {{ Router::new(){fragment} }}");
    scan(&Files::from([
        (String::new(), syn::parse_file(app).unwrap()),
        ("split".into(), syn::parse_file(&helper).unwrap()),
    ]))
}

pub(super) fn fixture(fragment: &str) -> Vec<Route> {
    split(APP, fragment)
}

#[test]
fn moving_a_chain_into_a_merged_module_preserves_its_group() {
    let inline = format!(
        "fn build_app() -> Router {{
        Router::new(){EXAMPLE}.route_layer(axum::middleware::from_fn_with_state(
            state.clone(), auth::require_principal,
        ))
    }}"
    );
    let original = scan(&Files::from([(
        String::new(),
        syn::parse_file(&inline).unwrap(),
    )]));
    check_inventory(&original, EXPECTED);
    assert_eq!(original, fixture(EXAMPLE));
}

#[test]
#[should_panic(expected = "missing registration")]
fn a_method_left_out_of_the_new_file_fails() {
    check_inventory(
        &fixture(r#".route("/items", get(routes::items::list))"#),
        EXPECTED,
    );
}

#[test]
#[should_panic(expected = "unconnected route module")]
fn an_undeclared_file_is_not_a_mount() {
    split("fn build_app() -> Router { Router::new() }", EXAMPLE);
}

#[test]
#[should_panic(expected = "unmounted route sites")]
fn declaring_a_module_without_merging_it_fails() {
    split(
        "mod split; fn build_app() -> Router { Router::new() }",
        EXAMPLE,
    );
}

#[test]
#[should_panic(expected = "duplicate route path")]
fn repeating_a_path_across_files_fails() {
    split(&APP.replace(".merge", &format!("{EXAMPLE}.merge")), EXAMPLE);
}

#[test]
#[should_panic(expected = "route inventory mismatch")]
fn a_merge_outside_the_auth_layer_fails() {
    let app = "mod split; fn build_app() -> Router {
        Router::new().route_layer(axum::middleware::from_fn_with_state(
            state.clone(), auth::require_principal,
        )).merge(split::mount())
    }";
    check_inventory(&split(app, EXAMPLE), EXPECTED);
}
