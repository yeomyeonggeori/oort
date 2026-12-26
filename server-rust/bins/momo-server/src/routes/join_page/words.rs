//! Every sentence of the invite page and its card, in the seven languages of the app (ADR-0243 D2, #4253).
//!
//! Whoever reads the page has no app yet, so the sentences are the page's own and not the app's catalogs. The page speaks
//! the language the reader's browser asks for ([`for_reader`]), the card the one of the app the invite was made in
//! ([`for_card`]): a messenger that reads a link says nothing about who will see the card.
//!
//! A language with a line missing does not compile, and [`tests`] holds each line to its places. Korean and English are
//! finished; the other five are drafts.

use super::markup::{fill, Markup, Value};

macro_rules! words {
    ($($(#[$about:meta])* $line:ident,)*) => {
        /// The page and the card in one language. `{…}` is where a value goes ([`fill`]).
        pub struct Words {
            /// As `invite_code` and `Intl` name it ([`momo_settings::INVITE_CARD_LOCALES`]).
            pub language: &'static str,
            /// What a date calls the months.
            pub months: [&'static str; 12],
            $($(#[$about])* pub $line: &'static str,)*
        }

        #[cfg(test)]
        impl Words {
            fn lines(&self) -> Vec<(&'static str, &'static str)> {
                vec![$((stringify!($line), self.$line),)*]
            }
        }
    };
}

words! {
    // the card
    /// Places: `workspace`.
    card_title,
    /// Places: `maker` · `day` · `people`.
    card_from,
    card_short,
    // a date and a number of people
    /// Places: `month` · `day`.
    day,
    one_person,
    /// Places: `count`.
    people,
    // an invite
    /// Places: `maker` · `workspace`.
    invited_by,
    /// Places: `workspace`.
    invited_to,
    invited,
    /// Places: `day` · `people`.
    until,
    // the ways in
    join_web,
    join_mac,
    join_iphone,
    join_phone,
    join_a_mac,
    have_it,
    open,
    scan,
    qr,
    testflight,
    // the two steps after the app
    step_get_mac,
    step_open_mac,
    step_get_iphone,
    step_open_iphone,
    applications,
    // when the app did not open
    not_opened,
    not_opened_iphone,
    not_opened_mac,
    get_app,
    // taking the address along
    on_your_mac,
    copy_address,
    copy,
    copied,
    by_hand,
    server,
    code,
    // no invite to show
    over,
    over_next,
    cut,
    cut_next,
    already_in,
    sign_in_app,
    sign_in_web,
}

impl Words {
    /// A day as this language writes it, without the year: an invite stands thirty days at most.
    pub fn day(&self, (month, day): (u32, u32)) -> String {
        let month = usize::try_from(month)
            .ok()
            .and_then(|month| month.checked_sub(1));
        let month = month
            .and_then(|at| self.months.get(at))
            .copied()
            .unwrap_or_default();
        said(self.day, &[("{month}", month), ("{day}", &day.to_string())])
    }

    /// How many people the invite was made for.
    pub fn people(&self, count: i32) -> String {
        if count == 1 {
            return self.one_person.to_string();
        }
        said(self.people, &[("{count}", &count.to_string())])
    }

    /// `until` with its people in it and its day still open, for the script: it says the day over in the reader's own
    /// time zone.
    pub fn until_some_day(&self, people: i32) -> String {
        said(self.until, &[("{people}", &self.people(people))])
    }
}

/// Our own words put into our own sentence. What somebody else wrote goes through [`fill`].
fn said(sentence: &str, parts: &[(&str, &str)]) -> String {
    parts
        .iter()
        .fold(sentence.to_string(), |said, (place, part)| {
            said.replace(place, part)
        })
}

/// `one` in two languages, for a card nobody said the language of (D2).
pub fn in_two_languages(one: impl Fn(&'static Words) -> &'static str) -> Markup {
    let [korean, english, ..] = &WORDS;
    fill(
        "{korean} {english}",
        &[
            ("korean", Value::Text(one(korean))),
            ("english", Value::Text(one(english))),
        ],
    )
}

/// The language the card of an invite is written in: the one its maker's app speaks.
pub fn for_card(language: &str) -> Option<&'static Words> {
    WORDS.iter().find(|words| words.language == language)
}

/// The language a reader's browser asks for (`Accept-Language`), found the way the app finds one in the device's list
/// (`matchDeviceLocale` of the core). English when it asks for none of ours.
pub fn for_reader(accept: &str) -> &'static Words {
    let mut asked: Vec<(u32, &str)> = accept
        .split(',')
        .take(MOST_LANGUAGES_READ)
        .filter_map(|one| {
            let (tag, rest) = one.split_once(';').unwrap_or((one, ""));
            let weight = match rest.trim().strip_prefix("q=") {
                Some(weight) => weight.trim().parse::<f32>().ok()?,
                None => 1.0,
            };
            // Thousandths, which is as fine as the header can say it.
            Some(((weight.clamp(0.0, 1.0) * 1000.0) as u32, tag.trim()))
        })
        .filter(|(weight, _)| *weight > 0)
        .collect();
    // Equal ones stay in the order they were said.
    asked.sort_by_key(|(weight, _)| std::cmp::Reverse(*weight));
    asked
        .into_iter()
        .find_map(|(_, tag)| for_card(spoken(tag)?))
        .unwrap_or(&WORDS[1])
}

/// A browser asks for a handful; the rest of a longer list is not read.
const MOST_LANGUAGES_READ: usize = 32;

/// The one of our languages a tag asks for.
fn spoken(tag: &str) -> Option<&'static str> {
    let tag = tag.to_ascii_lowercase();
    let mut parts = tag.split('-');
    Some(match parts.next()? {
        "ko" => "ko-KR",
        "en" => "en-US",
        "ja" => "ja-JP",
        "es" => "es-419",
        "fr" => "fr-FR",
        "zh" => {
            let parts: Vec<&str> = parts.collect();
            let traditional = parts.contains(&"hant")
                || (!parts.contains(&"hans")
                    && parts.iter().any(|part| matches!(*part, "tw" | "hk" | "mo")));
            if traditional {
                "zh-Hant"
            } else {
                "zh-Hans"
            }
        }
        _ => return None,
    })
}

/// Korean and English first: they are the two a card says when nobody said its language.
pub static WORDS: [Words; 7] = [
    Words {
        language: "ko-KR",
        months: [
            "1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12",
        ],
        card_title: "{workspace}에 초대해요",
        card_from: "{maker}님이 보냈어요. {day}까지, {people}",
        card_short: "초대를 받았어요.",
        day: "{month}월 {day}일",
        one_person: "한 명",
        people: "{count}명",
        invited_by: "{maker}님이 {workspace}에 초대했어요",
        invited_to: "{workspace}에 초대받았어요",
        invited: "초대를 받았어요",
        until: "{day}까지 · {people}",
        join_web: "웹에서 참여",
        join_mac: "맥 앱으로 참여",
        join_iphone: "아이폰 앱으로 참여",
        join_phone: "폰으로 참여",
        join_a_mac: "맥으로 참여",
        have_it: "이미 있어요",
        open: "oort에서 열기",
        scan: "카메라로 찍어요",
        qr: "초대 QR",
        testflight: "지금은 팀에서 보낸 TestFlight 초대로 받아요.",
        step_get_mac: "받은 파일을 열고 끌어 옮겨요",
        step_open_mac: "다 옮겼으면 여기서 열어요",
        step_get_iphone: "App Store에서 받아요",
        step_open_iphone: "다 받았으면 여기서 열어요",
        applications: "응용 프로그램",
        not_opened: "안 열렸나요?",
        not_opened_iphone: "Safari나 Chrome에서 열어 주세요.",
        not_opened_mac: "앱이 아직 없으면 먼저 받아 주세요.",
        get_app: "앱 받기",
        on_your_mac: "맥에서 이 주소를 열어 주세요.",
        copy_address: "주소 복사",
        copy: "복사",
        copied: "복사했어요",
        by_hand: "직접 입력",
        server: "서버 주소",
        code: "초대 코드",
        over: "이 초대는 지금 쓸 수 없어요",
        over_next: "보낸 분께 새 링크를 부탁해 주세요.",
        cut: "링크가 잘려서 왔어요",
        cut_next: "받은 주소를 통째로 눌러 주세요.",
        already_in: "이미 들어왔다면",
        sign_in_app: "oort에서 로그인",
        sign_in_web: "웹에서 로그인",
    },
    Words {
        language: "en-US",
        months: [
            "January",
            "February",
            "March",
            "April",
            "May",
            "June",
            "July",
            "August",
            "September",
            "October",
            "November",
            "December",
        ],
        card_title: "You’re invited to {workspace}",
        card_from: "From {maker}. For {people}, until {day}",
        card_short: "You’re invited.",
        day: "{month} {day}",
        one_person: "1 person",
        people: "{count} people",
        invited_by: "{maker} invited you to {workspace}",
        invited_to: "You’re invited to {workspace}",
        invited: "You’re invited",
        until: "Until {day} · {people}",
        join_web: "Join on the web",
        join_mac: "Join on Mac",
        join_iphone: "Join on iPhone",
        join_phone: "Join on phone",
        join_a_mac: "Join on a Mac",
        have_it: "I have it",
        open: "Open in oort",
        scan: "Scan with camera",
        qr: "Invite QR code",
        testflight: "For now, install it from your team’s TestFlight invite.",
        step_get_mac: "Open the file and drag it over",
        step_open_mac: "Once it’s moved, open it here",
        step_get_iphone: "Get it from the App Store",
        step_open_iphone: "When it’s ready, open it here",
        applications: "Applications",
        not_opened: "Didn’t open?",
        not_opened_iphone: "Open this link in Safari or Chrome.",
        not_opened_mac: "If you don’t have the app yet, get it first.",
        get_app: "Get the app",
        on_your_mac: "Open this link on your Mac.",
        copy_address: "Copy link",
        copy: "Copy",
        copied: "Copied",
        by_hand: "Enter manually",
        server: "Server",
        code: "Invite code",
        over: "This invite can’t be used right now",
        over_next: "Ask the person who sent it for a new link.",
        cut: "Part of the link is missing",
        cut_next: "Open the whole address you were sent.",
        already_in: "Already joined?",
        sign_in_app: "Sign in to the oort app",
        sign_in_web: "Sign in on the web",
    },
    Words {
        language: "ja-JP",
        months: [
            "1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12",
        ],
        card_title: "{workspace}に招待します",
        card_from: "{maker}さんから。{day}まで、{people}",
        card_short: "招待が届きました。",
        day: "{month}月{day}日",
        one_person: "1人",
        people: "{count}人",
        invited_by: "{maker}さんが{workspace}に招待しました",
        invited_to: "{workspace}に招待されました",
        invited: "招待が届きました",
        until: "{day}まで · {people}",
        join_web: "Webで参加",
        join_mac: "Macで参加",
        join_iphone: "iPhoneで参加",
        join_phone: "スマホで参加",
        join_a_mac: "Macで参加",
        have_it: "もうあります",
        open: "oortで開く",
        scan: "カメラで読み取ります",
        qr: "招待QRコード",
        testflight: "今は、チームから届いたTestFlightの招待から入手できます。",
        step_get_mac: "届いたファイルを開いてドラッグします",
        step_open_mac: "移したら、ここから開きます",
        step_get_iphone: "App Storeで入手します",
        step_open_iphone: "入手したら、ここから開きます",
        applications: "アプリケーション",
        not_opened: "開きませんでしたか？",
        not_opened_iphone: "SafariかChromeで開いてください。",
        not_opened_mac: "アプリがまだなければ、先に入手してください。",
        get_app: "アプリを入手",
        on_your_mac: "Macでこのリンクを開いてください。",
        copy_address: "リンクをコピー",
        copy: "コピー",
        copied: "コピーしました",
        by_hand: "手動で入力",
        server: "サーバー",
        code: "招待コード",
        over: "この招待は今は使えません",
        over_next: "送ってくれた方に新しいリンクを頼んでください。",
        cut: "リンクが途中で切れています",
        cut_next: "届いたアドレスを丸ごと開いてください。",
        already_in: "もう参加している場合",
        sign_in_app: "oortでログイン",
        sign_in_web: "Webでログイン",
    },
    Words {
        language: "zh-Hans",
        months: [
            "1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12",
        ],
        card_title: "邀请你加入 {workspace}",
        card_from: "来自 {maker}。限 {people}，有效期至{day}",
        card_short: "你收到了一个邀请。",
        day: "{month}月{day}日",
        one_person: "1 人",
        people: "{count} 人",
        invited_by: "{maker} 邀请你加入 {workspace}",
        invited_to: "你受邀加入 {workspace}",
        invited: "你收到了一个邀请",
        until: "有效期至{day} · {people}",
        join_web: "在网页上加入",
        join_mac: "用 Mac 加入",
        join_iphone: "用 iPhone 加入",
        join_phone: "用手机加入",
        join_a_mac: "在 Mac 上加入",
        have_it: "已经装好了",
        open: "在 oort 中打开",
        scan: "用相机扫一扫",
        qr: "邀请二维码",
        testflight: "目前请通过团队发来的 TestFlight 邀请安装。",
        step_get_mac: "打开下载的文件，拖过去",
        step_open_mac: "拖好后，在这里打开",
        step_get_iphone: "从 App Store 下载",
        step_open_iphone: "下载好后，在这里打开",
        applications: "应用程序",
        not_opened: "没有打开？",
        not_opened_iphone: "请在 Safari 或 Chrome 中打开。",
        not_opened_mac: "如果还没有应用，请先下载。",
        get_app: "下载应用",
        on_your_mac: "请在 Mac 上打开这个链接。",
        copy_address: "复制链接",
        copy: "复制",
        copied: "已复制",
        by_hand: "手动输入",
        server: "服务器地址",
        code: "邀请码",
        over: "这个邀请现在无法使用",
        over_next: "请向发送邀请的人要一个新链接。",
        cut: "链接不完整",
        cut_next: "请打开收到的完整地址。",
        already_in: "已经加入了？",
        sign_in_app: "在 oort 中登录",
        sign_in_web: "在网页上登录",
    },
    Words {
        language: "zh-Hant",
        months: [
            "1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12",
        ],
        card_title: "邀請你加入 {workspace}",
        card_from: "來自 {maker}。限 {people}，有效至{day}",
        card_short: "你收到了一個邀請。",
        day: "{month}月{day}日",
        one_person: "1 人",
        people: "{count} 人",
        invited_by: "{maker} 邀請你加入 {workspace}",
        invited_to: "你受邀加入 {workspace}",
        invited: "你收到了一個邀請",
        until: "有效至{day} · {people}",
        join_web: "在網頁上加入",
        join_mac: "用 Mac 加入",
        join_iphone: "用 iPhone 加入",
        join_phone: "用手機加入",
        join_a_mac: "在 Mac 上加入",
        have_it: "已經裝好了",
        open: "在 oort 中開啟",
        scan: "用相機掃描",
        qr: "邀請 QR 碼",
        testflight: "目前請透過團隊寄來的 TestFlight 邀請安裝。",
        step_get_mac: "打開下載的檔案，拖過去",
        step_open_mac: "拖好後，在這裡開啟",
        step_get_iphone: "從 App Store 下載",
        step_open_iphone: "下載好後，在這裡開啟",
        applications: "應用程式",
        not_opened: "沒有打開？",
        not_opened_iphone: "請在 Safari 或 Chrome 中打開。",
        not_opened_mac: "如果還沒有 App，請先下載。",
        get_app: "下載 App",
        on_your_mac: "請在 Mac 上打開這個連結。",
        copy_address: "複製連結",
        copy: "複製",
        copied: "已複製",
        by_hand: "手動輸入",
        server: "伺服器位址",
        code: "邀請碼",
        over: "這個邀請目前無法使用",
        over_next: "請向傳送邀請的人要一個新連結。",
        cut: "連結不完整",
        cut_next: "請打開收到的完整網址。",
        already_in: "已經加入了？",
        sign_in_app: "在 oort 中登入",
        sign_in_web: "在網頁上登入",
    },
    Words {
        language: "es-419",
        months: [
            "enero",
            "febrero",
            "marzo",
            "abril",
            "mayo",
            "junio",
            "julio",
            "agosto",
            "septiembre",
            "octubre",
            "noviembre",
            "diciembre",
        ],
        card_title: "Te invitamos a {workspace}",
        card_from: "De {maker}. Para {people}, hasta el {day}",
        card_short: "Recibiste una invitación.",
        day: "{day} de {month}",
        one_person: "1 persona",
        people: "{count} personas",
        invited_by: "{maker} te invitó a {workspace}",
        invited_to: "Recibiste una invitación a {workspace}",
        invited: "Recibiste una invitación",
        until: "Hasta el {day} · {people}",
        join_web: "Unirme en la web",
        join_mac: "Unirme en Mac",
        join_iphone: "Unirme en iPhone",
        join_phone: "Unirme en el teléfono",
        join_a_mac: "Unirme en una Mac",
        have_it: "Ya la tengo",
        open: "Abrir en oort",
        scan: "Escanea con la cámara",
        qr: "Código QR de la invitación",
        testflight: "Por ahora, instálala con la invitación de TestFlight de tu equipo.",
        step_get_mac: "Abre el archivo y arrástralo",
        step_open_mac: "Cuando termines, ábrela aquí",
        step_get_iphone: "Descárgala de la App Store",
        step_open_iphone: "Cuando esté lista, ábrela aquí",
        applications: "Aplicaciones",
        not_opened: "¿No se abrió?",
        not_opened_iphone: "Abre este enlace en Safari o Chrome.",
        not_opened_mac: "Si aún no tienes la app, descárgala primero.",
        get_app: "Descargar la app",
        on_your_mac: "Abre este enlace en tu Mac.",
        copy_address: "Copiar enlace",
        copy: "Copiar",
        copied: "Copiado",
        by_hand: "Ingresar a mano",
        server: "Servidor",
        code: "Código",
        over: "Esta invitación no se puede usar ahora",
        over_next: "Pide un enlace nuevo a quien te la envió.",
        cut: "El enlace llegó cortado",
        cut_next: "Abre la dirección completa que recibiste.",
        already_in: "¿Ya te uniste?",
        sign_in_app: "Iniciar sesión en la app oort",
        sign_in_web: "Iniciar sesión en la web",
    },
    Words {
        language: "fr-FR",
        months: [
            "janvier",
            "février",
            "mars",
            "avril",
            "mai",
            "juin",
            "juillet",
            "août",
            "septembre",
            "octobre",
            "novembre",
            "décembre",
        ],
        card_title: "Rejoignez {workspace}",
        card_from: "De la part de {maker}. Pour {people}, jusqu’au {day}",
        card_short: "Vous avez reçu une invitation.",
        day: "{day} {month}",
        one_person: "1 personne",
        people: "{count} personnes",
        invited_by: "{maker} vous invite à rejoindre {workspace}",
        invited_to: "Vous avez reçu une invitation à {workspace}",
        invited: "Vous avez reçu une invitation",
        until: "Jusqu’au {day} · {people}",
        join_web: "Rejoindre sur le web",
        join_mac: "Rejoindre sur Mac",
        join_iphone: "Rejoindre sur iPhone",
        join_phone: "Rejoindre par téléphone",
        join_a_mac: "Rejoindre sur un Mac",
        have_it: "Je l’ai déjà",
        open: "Ouvrir dans oort",
        scan: "Scannez avec l’appareil photo",
        qr: "Code QR d’invitation",
        testflight: "Pour l’instant, installez-la avec l’invitation TestFlight de votre équipe.",
        step_get_mac: "Ouvrez le fichier et faites glisser",
        step_open_mac: "Une fois déplacée, ouvrez-la ici",
        step_get_iphone: "Téléchargez-la sur l’App Store",
        step_open_iphone: "Une fois prête, ouvrez-la ici",
        applications: "Applications",
        not_opened: "Rien ne s’ouvre ?",
        not_opened_iphone: "Ouvrez ce lien dans Safari ou Chrome.",
        not_opened_mac: "Si vous n’avez pas encore l’app, téléchargez-la d’abord.",
        get_app: "Obtenir l’app",
        on_your_mac: "Ouvrez ce lien sur votre Mac.",
        copy_address: "Copier le lien",
        copy: "Copier",
        copied: "Copié",
        by_hand: "Saisir à la main",
        server: "Serveur",
        code: "Code",
        over: "Cette invitation n’est pas utilisable pour le moment",
        over_next: "Demandez un nouveau lien à la personne qui l’a envoyée.",
        cut: "Le lien est arrivé incomplet",
        cut_next: "Ouvrez l’adresse complète que vous avez reçue.",
        already_in: "Déjà membre ?",
        sign_in_app: "Se connecter dans l’app oort",
        sign_in_web: "Se connecter sur le web",
    },
];

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeSet;

    fn places(line: &str) -> BTreeSet<&str> {
        line.split('{')
            .skip(1)
            .filter_map(|rest| rest.split_once('}'))
            .map(|(name, _)| name)
            .collect()
    }

    #[test]
    fn the_seven_languages_are_the_ones_a_card_can_be_in() {
        let ours: Vec<&str> = WORDS.iter().map(|words| words.language).collect();
        assert_eq!(ours, momo_settings::INVITE_CARD_LOCALES);
    }

    /// A line left empty, one that lost a place, one nobody translated.
    #[test]
    fn no_language_misses_a_line_or_a_place_in_one() {
        let [korean, ..] = &WORDS;
        for words in &WORDS {
            for ((name, line), (_, first)) in words.lines().into_iter().zip(korean.lines()) {
                let at = format!("{} {name}", words.language);
                assert!(!line.trim().is_empty(), "{at} is empty");
                assert_eq!(line, line.trim(), "{at} has white space around it");
                assert_eq!(places(line), places(first), "{at}: {line}");
                assert!(
                    words.language == korean.language || line != first,
                    "{at} still says it in Korean: {line}"
                );
                assert!(
                    words.language == korean.language
                        || !line.chars().any(|c| ('가'..='힣').contains(&c)),
                    "{at} has Korean in it: {line}"
                );
            }
            assert!(
                words.months.iter().all(|month| !month.is_empty()),
                "{}",
                words.language
            );
            let months: BTreeSet<&str> = words.months.into_iter().collect();
            assert_eq!(months.len(), 12, "{}", words.language);
        }
        // A pair of languages with many lines in common is a language somebody copied and forgot.
        for (at, one) in WORDS.iter().enumerate() {
            for other in &WORDS[at + 1..] {
                let pairs = one.lines().into_iter().zip(other.lines());
                let same: Vec<_> = pairs.filter(|(a, b)| a.1 == b.1).map(|(a, _)| a).collect();
                assert!(
                    same.len() <= 8,
                    "{} and {}: {same:?}",
                    one.language,
                    other.language
                );
            }
        }
    }

    #[test]
    fn a_day_and_a_number_of_people_are_said_as_each_language_says_them() {
        let said: Vec<String> = WORDS
            .iter()
            .map(|words| {
                format!(
                    "{} · {} · {}",
                    words.day((8, 1)),
                    words.people(1),
                    words.people(12)
                )
            })
            .collect();
        assert_eq!(
            said,
            [
                "8월 1일 · 한 명 · 12명",
                "August 1 · 1 person · 12 people",
                "8月1日 · 1人 · 12人",
                "8月1日 · 1 人 · 12 人",
                "8月1日 · 1 人 · 12 人",
                "1 de agosto · 1 persona · 12 personas",
                "1 août · 1 personne · 12 personnes",
            ]
        );
        assert_eq!(WORDS[0].until_some_day(1), "{day}까지 · 한 명");
    }

    #[test]
    fn a_reader_gets_the_first_of_our_languages_they_ask_for() {
        for (accept, language) in [
            ("ko-KR,ko;q=0.9,en-US;q=0.8", "ko-KR"),
            ("ko", "ko-KR"),
            ("en-GB", "en-US"),
            ("ja", "ja-JP"),
            ("es-ES,es;q=0.9", "es-419"),
            ("fr-CA", "fr-FR"),
            ("zh", "zh-Hans"),
            ("zh-CN", "zh-Hans"),
            ("zh-SG", "zh-Hans"),
            ("zh-TW", "zh-Hant"),
            ("zh-HK", "zh-Hant"),
            ("zh-Hant-TW", "zh-Hant"),
            ("zh-Hans-HK", "zh-Hans"),
            // The weight decides before the order, and nothing at all is a no.
            ("en;q=0.5, ja;q=0.9", "ja-JP"),
            ("de, fr;q=0.4, ko;q=0.4", "fr-FR"),
            ("ko;q=0, en;q=0.1", "en-US"),
            // Nothing of ours, nothing at all, nonsense.
            ("de-DE,nl;q=0.9", "en-US"),
            ("*", "en-US"),
            ("", "en-US"),
            (";;;,q=1,ko;q=many", "en-US"),
        ] {
            assert_eq!(for_reader(accept).language, language, "{accept:?}");
        }
        let long = format!("{}ko", "xx,".repeat(5_000));
        assert_eq!(for_reader(&long).language, "en-US");
    }

    #[test]
    fn a_card_in_no_known_language_says_it_in_two() {
        assert_eq!(
            in_two_languages(|words| words.card_short).as_str(),
            "초대를 받았어요. You’re invited."
        );
        assert!(for_card("de-DE").is_none());
        assert_eq!(for_card("ja-JP").map(|words| words.language), Some("ja-JP"));
    }
}
