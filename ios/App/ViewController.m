#import "ViewController.h"
#import <WebKit/WebKit.h>

// Declared in AppDelegate.m.
extern NSString *const WANodeExitedNotification;
extern NSString *WALogFilePath(void);
extern void WALog(NSString *format, ...);

static NSString *const kLocalURL = @"http://127.0.0.1:3000/";
// The heartbeat asks /api/ping, which touches neither the database nor WhatsApp. Probing a real
// endpoint made a busy server look like a dead one: one heavy contacts request blocked the loop for
// long enough to fail three probes, and the panel covered a server that was working.
static NSString *const kStateURL = @"http://127.0.0.1:3000/api/ping";
static const NSInteger kMaxAttempts = 40;
static const NSTimeInterval kHeartbeatInterval = 5.0;
// A busy route on a phone can hold the loop for a few seconds; that is not a dead server. The
// page only goes to the error screen after this many misses AND one slow confirmation probe.
static const NSInteger kFailuresBeforeError = 6;

@interface ViewController () <WKNavigationDelegate>
@property (strong, nonatomic) WKWebView *webView;
@property (strong, nonatomic) UILabel *statusLabel;
@property (strong, nonatomic) UIButton *retryButton;
@property (strong, nonatomic) NSTimer *heartbeat;
@property (strong, nonatomic) NSTimer *recovery;
@property (nonatomic) NSInteger attempts;
@property (nonatomic) NSInteger consecutiveFailures;
@property (nonatomic) BOOL nodeGone;
@property (nonatomic) BOOL showingError;
@property (nonatomic) BOOL panelUp;
@end

@implementation ViewController

- (void)viewDidLoad {
    [super viewDidLoad];
    // The panel's own background, so the app never flashes white between launch and first paint.
    self.view.backgroundColor = [UIColor colorWithRed:0.969 green:0.973 blue:0.976 alpha:1.0];

    WKWebViewConfiguration *config = [[WKWebViewConfiguration alloc] init];
    config.allowsInlineMediaPlayback = YES;
    // The panel is a native-feeling app, not a web page: no link previews on long press, no
    // automatic zoom, and the page itself handles the safe-area insets through CSS.
    config.suppressesIncrementalRendering = NO;
    config.preferences.fraudulentWebsiteWarningEnabled = YES;
    self.webView = [[WKWebView alloc] initWithFrame:self.view.bounds configuration:config];
    self.webView.navigationDelegate = self;
    self.webView.autoresizingMask = UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
    self.webView.opaque = NO;
    self.webView.backgroundColor = [UIColor colorWithRed:0.969 green:0.973 blue:0.976 alpha:1.0];
    if (@available(iOS 15.0, *)) {
        self.webView.underPageBackgroundColor = [UIColor colorWithRed:0.969 green:0.973 blue:0.976 alpha:1.0];
    }
    self.webView.scrollView.contentInsetAdjustmentBehavior = UIScrollViewContentInsetAdjustmentNever;
    self.webView.scrollView.showsVerticalScrollIndicator = NO;
    // Pinch to zoom is allowed: text that is too small to read is a defect, and taking the gesture
    // away is not the fix for a layout that should have been readable in the first place.
    self.webView.scrollView.maximumZoomScale = 3.0;
    self.webView.scrollView.minimumZoomScale = 1.0;
    self.webView.allowsBackForwardNavigationGestures = NO;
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
    [self.heartbeat invalidate];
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
                WALog(@"panel: loading %@ from the local server", kLocalURL);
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

// Once the panel is up, keep checking that the server is still there. A server that dies after the
// page loads leaves a rendered page whose every tap fails with WebKit's "Load failed", which is
// exactly what a user cannot diagnose.
- (void)startHeartbeat {
    [self.heartbeat invalidate];
    self.consecutiveFailures = 0;
    __weak typeof(self) weakSelf = self;
    self.heartbeat = [NSTimer scheduledTimerWithTimeInterval:kHeartbeatInterval repeats:YES block:^(NSTimer *timer) {
        [weakSelf probe];
    }];
}

- (void)probe {
    if (self.showingError) return;

    NSMutableURLRequest *request = [NSMutableURLRequest requestWithURL:[NSURL URLWithString:kStateURL]];
    request.timeoutInterval = 4;
    request.cachePolicy = NSURLRequestReloadIgnoringLocalCacheData;

    [[[NSURLSession sharedSession] dataTaskWithRequest:request completionHandler:^(NSData *data, NSURLResponse *response, NSError *error) {
        NSInteger code = [(NSHTTPURLResponse *)response statusCode];
        dispatch_async(dispatch_get_main_queue(), ^{
            if (self.showingError) return;
            if (code >= 200 && code < 400) {
                self.consecutiveFailures = 0;
                return;
            }
            self.consecutiveFailures += 1;
            if (self.consecutiveFailures == 1) {
                WALog(@"heartbeat: %@ did not answer (%@)", kStateURL, error.localizedDescription ?: @"no response");
            }
            if (self.consecutiveFailures >= kFailuresBeforeError) {
                [self confirmBeforeError:error.localizedDescription ?: @"مفيش رد"];
            }
        });
    }] resume];
}

// One last slow probe before the page is replaced: a route that hung for half a minute is not the
// same thing as a node that stopped, and the app should not accuse it of being dead.
- (void)confirmBeforeError:(NSString *)lastError {
    if (self.showingError) return;
    NSMutableURLRequest *request = [NSMutableURLRequest requestWithURL:[NSURL URLWithString:kStateURL]];
    request.timeoutInterval = 10;
    request.cachePolicy = NSURLRequestReloadIgnoringLocalCacheData;
    [[[NSURLSession sharedSession] dataTaskWithRequest:request completionHandler:^(NSData *data, NSURLResponse *response, NSError *error) {
        NSInteger code = [(NSHTTPURLResponse *)response statusCode];
        dispatch_async(dispatch_get_main_queue(), ^{
            if (self.showingError) return;
            if (code >= 200 && code < 400) {
                WALog(@"heartbeat: the server answered the slow probe, staying up");
                self.consecutiveFailures = 0;
                return;
            }
            [self showError:[NSString stringWithFormat:@"السيرفر الداخلي وقف وهو شغال (%ld محاولات فاشلة). آخر خطأ: %@",
                             (long)self.consecutiveFailures, lastError]];
        });
    }] resume];
}

// A server that missed a few probes is not necessarily gone: the phone's engine can be held for a
// while by one long job, and it answers again on its own. Watch it slowly from the error page and
// put the panel back by itself, so a busy minute never costs him a restart or a tap.
- (void)startRecoveryProbe {
    [self.recovery invalidate];
    if (self.nodeGone) return;
    __weak typeof(self) weakSelf = self;
    self.recovery = [NSTimer scheduledTimerWithTimeInterval:6.0 repeats:YES block:^(NSTimer *timer) {
        [weakSelf probeForRecovery];
    }];
}

- (void)probeForRecovery {
    if (!self.showingError || self.nodeGone) {
        [self.recovery invalidate];
        return;
    }
    NSMutableURLRequest *request = [NSMutableURLRequest requestWithURL:[NSURL URLWithString:kStateURL]];
    request.timeoutInterval = 8;
    request.cachePolicy = NSURLRequestReloadIgnoringLocalCacheData;
    __weak typeof(self) weakSelf = self;
    [[[NSURLSession sharedSession] dataTaskWithRequest:request completionHandler:^(NSData *data, NSURLResponse *response, NSError *error) {
        NSInteger code = [(NSHTTPURLResponse *)response statusCode];
        dispatch_async(dispatch_get_main_queue(), ^{
            if (!weakSelf.showingError || weakSelf.nodeGone) return;
            if (code >= 200 && code < 400) {
                WALog(@"heartbeat: the server answered again, putting the panel back");
                [weakSelf.recovery invalidate];
                weakSelf.showingError = NO;
                weakSelf.consecutiveFailures = 0;
                weakSelf.retryButton.hidden = YES;
                weakSelf.statusLabel.hidden = YES;
                [weakSelf.webView loadRequest:[NSURLRequest requestWithURL:[NSURL URLWithString:kLocalURL]
                                                              cachePolicy:NSURLRequestReloadIgnoringLocalCacheData
                                                          timeoutInterval:20]];
                [weakSelf startHeartbeat];
            }
        });
    }] resume];
}

- (void)nodeExited:(NSNotification *)note {
    NSNumber *code = note.userInfo[@"code"];
    dispatch_async(dispatch_get_main_queue(), ^{
        if (self.showingError) return;
        // Even when the panel is already up: a dead node behind a live page is exactly the
        // "Load failed" state, and it has to be visible.
        self.nodeGone = YES;
        [self.heartbeat invalidate];
        [self showError:[NSString stringWithFormat:@"نود وقف (code %@).", code ?: @"?"]];
    });
}

- (void)retry {
    [self.recovery invalidate];
    self.nodeGone = NO;
    self.showingError = NO;
    self.attempts = 0;
    self.retryButton.hidden = YES;
    self.webView.hidden = YES;
    self.statusLabel.hidden = NO;
    self.statusLabel.text = @"بيبدأ التشغيل…";
    [self connect];
}

/// Replaces the web view's contents with a plain page: what failed, then the log file itself,
/// then whatever the page recorded about its own failed requests.
- (void)showError:(NSString *)reason {
    self.showingError = YES;
    [self.heartbeat invalidate];
    [self startRecoveryProbe];
    self.statusLabel.hidden = YES;
    self.webView.hidden = NO;
    self.retryButton.hidden = NO;

    WALog(@"showing the error page: %@", reason);

    __weak typeof(self) weakSelf = self;
    // The page keeps its own record of failed fetches; pull it into the file so it travels with
    // the log instead of living only in the web view's storage.
    [self.webView evaluateJavaScript:@"(function(){try{return localStorage.getItem('wa-client-log')||''}catch(e){return ''}})()"
                   completionHandler:^(id result, NSError *error) {
        NSString *clientLog = [result isKindOfClass:[NSString class]] ? result : @"";
        if (clientLog.length > 0) {
            WALog(@"requests the page could not make:\n%@", clientLog);
        }
        [weakSelf renderErrorPage:reason clientLog:clientLog];
    }];
}

- (void)renderErrorPage:(NSString *)reason clientLog:(NSString *)clientLog {
    NSString *log = [self readLogTail];
    if (log.length == 0) log = @"(الملف لسه فاضي)";

    NSString *html = [NSString stringWithFormat:
        @"<!doctype html><html><head><meta charset='utf-8'>"
         "<meta name='viewport' content='width=device-width, initial-scale=1'>"
         "<style>body{font:15px -apple-system,system-ui;margin:0;padding:16px;background:#fff;color:#111}"
         "h1{font-size:17px;margin:0 0 6px}p{margin:0 0 12px;color:#333;font-size:14px}"
         "code{font:12px Menlo;color:#666}"
         "pre{white-space:pre-wrap;word-break:break-word;font:11px Menlo;background:#f5f5f7;"
         "padding:12px;border-radius:8px;margin:0 0 16px;color:#111}</style></head><body>"
         "<h1>%@</h1>"
         "<p>اللوج محفوظ في <code>Documents/logs/wa-control.log</code> — من تطبيق Files: "
         "On My iPhone ← WA Control ← logs.</p>"
         "%@"
         "<pre>%@</pre></body></html>",
        [self escapeHTML:reason],
        clientLog.length > 0 ? [NSString stringWithFormat:@"<p><b>الطلبات اللي الصفحة مقدرتش تعملها:</b></p><pre>%@</pre>", [self escapeHTML:clientLog]] : @"",
        [self escapeHTML:log]];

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

/* -------------------------------------------------------------- navigation */

- (void)webView:(WKWebView *)webView didFinishNavigation:(WKNavigation *)navigation {
    if (self.showingError) return;
    // A double tap on a button must not zoom the panel, and iOS must keep its own text size.
    [webView evaluateJavaScript:@"document.documentElement.style.webkitTextSizeAdjust='100%';document.addEventListener('gesturestart',function(e){e.preventDefault()},{passive:false});"
              completionHandler:nil];
    if (!self.panelUp) {
        self.panelUp = YES;
        WALog(@"panel loaded from %@", webView.URL.absoluteString);
        [self startHeartbeat];
    }
}

- (void)webView:(WKWebView *)webView didFailProvisionalNavigation:(WKNavigation *)navigation withError:(NSError *)error {
    if (self.showingError) return;
    WALog(@"web view failed to load %@: %@", webView.URL.absoluteString ?: kLocalURL, error.localizedDescription);
    self.panelUp = NO;
    [self.heartbeat invalidate];
    self.webView.hidden = YES;
    self.statusLabel.hidden = NO;
    self.statusLabel.text = @"إعادة المحاولة…";
    self.attempts = 0;
    [self performSelector:@selector(connect) withObject:nil afterDelay:1];
}

@end
