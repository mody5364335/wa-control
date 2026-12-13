#import "ViewController.h"
#import <WebKit/WebKit.h>

// Declared in AppDelegate.m.
extern NSString *const WANodeExitedNotification;
extern NSString *WALogFilePath(void);

static NSString *const kLocalURL = @"http://127.0.0.1:3000/";
static const NSInteger kMaxAttempts = 40;

@interface ViewController () <WKNavigationDelegate>
@property (strong, nonatomic) WKWebView *webView;
@property (strong, nonatomic) UILabel *statusLabel;
@property (strong, nonatomic) UIButton *retryButton;
@property (nonatomic) NSInteger attempts;
@property (nonatomic) BOOL nodeGone;
@property (nonatomic) BOOL showingError;
@end

@implementation ViewController

- (void)viewDidLoad {
    [super viewDidLoad];
    self.view.backgroundColor = [UIColor whiteColor];

    WKWebViewConfiguration *config = [[WKWebViewConfiguration alloc] init];
    config.allowsInlineMediaPlayback = YES;
    self.webView = [[WKWebView alloc] initWithFrame:self.view.bounds configuration:config];
    self.webView.navigationDelegate = self;
    self.webView.autoresizingMask = UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
    self.webView.hidden = YES;
    [self.view addSubview:self.webView];

    self.statusLabel = [[UILabel alloc] initWithFrame:self.view.bounds];
    self.statusLabel.textAlignment = NSTextAlignmentCenter;
    self.statusLabel.numberOfLines = 0;
    self.statusLabel.text = @"بيبدأ التشغيل…";
    self.statusLabel.autoresizingMask = UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
    [self.view addSubview:self.statusLabel];

    self.retryButton = [UIButton buttonWithType:UIButtonTypeSystem];
    [self.retryButton setTitle:@"إعادة المحاولة" forState:UIControlStateNormal];
    [self.retryButton addTarget:self action:@selector(retry) forControlEvents:UIControlEventTouchUpInside];
    self.retryButton.frame = CGRectMake(0, self.view.bounds.size.height - 50, self.view.bounds.size.width, 44);
    self.retryButton.autoresizingMask = UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleTopMargin;
    self.retryButton.hidden = YES;
    [self.view addSubview:self.retryButton];

    [[NSNotificationCenter defaultCenter] addObserver:self
                                             selector:@selector(nodeExited:)
                                                 name:WANodeExitedNotification
                                               object:nil];

    self.attempts = 0;
    [self connect];
}

- (void)dealloc {
    [[NSNotificationCenter defaultCenter] removeObserver:self];
}

// Node takes a moment to open the port; retry until the server answers.
- (void)connect {
    if (self.nodeGone) return;

    self.attempts += 1;
    NSURL *url = [NSURL URLWithString:kLocalURL];
    NSMutableURLRequest *request = [NSMutableURLRequest requestWithURL:url];
    request.timeoutInterval = 3;
    request.cachePolicy = NSURLRequestReloadIgnoringLocalCacheData;

    [[[NSURLSession sharedSession] dataTaskWithRequest:request completionHandler:^(NSData *data, NSURLResponse *response, NSError *error) {
        NSInteger code = [(NSHTTPURLResponse *)response statusCode];
        dispatch_async(dispatch_get_main_queue(), ^{
            if (self.nodeGone || self.showingError) return;
            if (code >= 200 && code < 400) {
                self.statusLabel.hidden = YES;
                self.webView.hidden = NO;
                [self.webView loadRequest:request];
            } else if (self.attempts < kMaxAttempts) {
                self.statusLabel.text = [NSString stringWithFormat:@"بيبدأ التشغيل… (%ld)", (long)self.attempts];
                [self performSelector:@selector(connect) withObject:nil afterDelay:0.5];
            } else {
                NSString *reason = error ? [NSString stringWithFormat:@"مقدرتش أوصل للسيرفر الداخلي: %@", error.localizedDescription]
                                         : @"السيرفر الداخلي مردّش.";
                [self showError:reason];
            }
        });
    }] resume];
}

- (void)nodeExited:(NSNotification *)note {
    NSNumber *code = note.userInfo[@"code"];
    dispatch_async(dispatch_get_main_queue(), ^{
        if (!self.webView.hidden || self.showingError) return; // the panel is already up
        self.nodeGone = YES;
        [self showError:[NSString stringWithFormat:@"نود وقف قبل ما يفتح السيرفر (code %@).", code ?: @"?"]];
    });
}

- (void)retry {
    self.nodeGone = NO;
    self.showingError = NO;
    self.attempts = 0;
    self.retryButton.hidden = YES;
    self.webView.hidden = YES;
    self.statusLabel.hidden = NO;
    self.statusLabel.text = @"بيبدأ التشغيل…";
    [self connect];
}

/// Replaces the web view's contents with a plain page: what failed, then the log file itself.
/// That way a build that breaks shows the reason on the phone instead of a white screen.
- (void)showError:(NSString *)reason {
    self.showingError = YES;
    self.statusLabel.hidden = YES;
    self.webView.hidden = NO;
    self.retryButton.hidden = NO;

    NSString *log = [self readLogTail];
    if (log.length == 0) log = @"(الملف لسه فاضي)";

    NSString *html = [NSString stringWithFormat:
        @"<!doctype html><html><head><meta charset='utf-8'>"
         "<meta name='viewport' content='width=device-width, initial-scale=1'>"
         "<style>body{font:15px -apple-system,system-ui;margin:0;padding:16px;background:#fff;color:#111}"
         "h1{font-size:17px;margin:0 0 6px}p{margin:0 0 12px;color:#333;font-size:14px}"
         "code{font:12px Menlo;color:#666}"
         "pre{white-space:pre-wrap;word-break:break-word;font:11px Menlo;background:#f5f5f7;"
         "padding:12px;border-radius:8px;margin:0 0 60px;color:#111}</style></head><body>"
         "<h1>%@</h1>"
         "<p>اللوج محفوظ في <code>Documents/logs/wa-control.log</code> — من تطبيق Files: "
         "On My iPhone ← WA Control ← logs.</p>"
         "<pre>%@</pre></body></html>",
        [self escapeHTML:reason], [self escapeHTML:log]];

    [self.webView loadHTMLString:html baseURL:nil];
}

- (NSString *)escapeHTML:(NSString *)text {
    NSMutableString *out = [text mutableCopy] ?: [NSMutableString string];
    [out replaceOccurrencesOfString:@"&" withString:@"&amp;" options:0 range:NSMakeRange(0, out.length)];
    [out replaceOccurrencesOfString:@"<" withString:@"&lt;" options:0 range:NSMakeRange(0, out.length)];
    [out replaceOccurrencesOfString:@">" withString:@"&gt;" options:0 range:NSMakeRange(0, out.length)];
    return out;
}

- (NSString *)readLogTail {
    NSFileHandle *handle = [NSFileHandle fileHandleForReadingAtPath:WALogFilePath()];
    if (handle == nil) return @"";

    @try {
        unsigned long long size = [handle seekToEndOfFile];
        const unsigned long long limit = 20000;
        [handle seekToFileOffset:size > limit ? size - limit : 0];
        NSData *data = [handle readDataToEndOfFile];
        [handle closeFile];
        return [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding] ?: @"";
    } @catch (NSException *exception) {
        return [NSString stringWithFormat:@"(could not read the log: %@)", exception.reason];
    }
}

- (void)webView:(WKWebView *)webView didFailProvisionalNavigation:(WKNavigation *)navigation withError:(NSError *)error {
    if (self.showingError) return;
    self.webView.hidden = YES;
    self.statusLabel.hidden = NO;
    self.statusLabel.text = @"إعادة المحاولة…";
    self.attempts = 0;
    [self performSelector:@selector(connect) withObject:nil afterDelay:1];
}

@end
