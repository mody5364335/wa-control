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
@property (strong, nonatomic) UITextView *logView;
@property (strong, nonatomic) UIButton *retryButton;
@property (nonatomic) NSInteger attempts;
@property (nonatomic) BOOL nodeGone;
@end

@implementation ViewController

- (void)viewDidLoad {
    [super viewDidLoad];
    self.view.backgroundColor = [UIColor colorWithRed:0.96 green:0.97 blue:0.97 alpha:1];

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

    // Shown instead of the spinner when Node never answers: the reason, then the log file itself.
    self.logView = [[UITextView alloc] initWithFrame:self.view.bounds];
    self.logView.editable = NO;
    self.logView.font = [UIFont fontWithName:@"Menlo" size:10] ?: [UIFont systemFontOfSize:10];
    self.logView.textColor = [UIColor colorWithWhite:0.1 alpha:1];
    self.logView.backgroundColor = [UIColor colorWithRed:0.98 green:0.98 blue:0.98 alpha:1];
    self.logView.textContainerInset = UIEdgeInsetsMake(44, 10, 60, 10);
    self.logView.autoresizingMask = UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
    self.logView.hidden = YES;
    [self.view addSubview:self.logView];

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
            if (self.nodeGone) return;
            if (code >= 200 && code < 400) {
                self.statusLabel.hidden = YES;
                self.logView.hidden = YES;
                self.webView.hidden = NO;
                [self.webView loadRequest:request];
            } else if (self.attempts < kMaxAttempts) {
                self.statusLabel.text = [NSString stringWithFormat:@"بيبدأ التشغيل… (%ld)", (long)self.attempts];
                [self performSelector:@selector(connect) withObject:nil afterDelay:0.5];
            } else {
                self.statusLabel.text = error ? [NSString stringWithFormat:@"مقدرتش أوصل للسيرفر الداخلي:\n%@", error.localizedDescription] : @"السيرفر الداخلي مردّش.";
                [self showLog];
            }
        });
    }] resume];
}

- (void)nodeExited:(NSNotification *)note {
    NSNumber *code = note.userInfo[@"code"];
    dispatch_async(dispatch_get_main_queue(), ^{
        if (!self.webView.hidden) return; // the UI is already up; leave it alone
        self.nodeGone = YES;
        self.statusLabel.text = [NSString stringWithFormat:@"نود وقف قبل ما يفتح السيرفر (code %@).", code ?: @"?"];
        [self showLog];
    });
}

- (void)retry {
    self.nodeGone = NO;
    self.attempts = 0;
    self.logView.hidden = YES;
    self.retryButton.hidden = YES;
    self.statusLabel.hidden = NO;
    self.statusLabel.text = @"بيبدأ التشغيل…";
    [self connect];
}

/// Puts the tail of Documents/logs/wa-control.log on screen: whatever broke, the reason is here.
- (void)showLog {
    NSString *text = [self readLogTail];
    if (text.length == 0) {
        text = @"مفيش لوج لسه. الملف بيتكتب في: Documents/logs/wa-control.log";
    }
    self.logView.text = [NSString stringWithFormat:@"%@\n\n— Documents/logs/wa-control.log —\n\n%@", self.statusLabel.text ?: @"", text];
    self.statusLabel.hidden = YES;
    self.logView.hidden = NO;
    self.retryButton.hidden = NO;
}

- (NSString *)readLogTail {
    NSString *path = WALogFilePath();
    NSFileHandle *handle = [NSFileHandle fileHandleForReadingAtPath:path];
    if (handle == nil) return @"";

    @try {
        unsigned long long size = [handle seekToEndOfFile];
        const unsigned long long limit = 20000;
        unsigned long long offset = size > limit ? size - limit : 0;
        [handle seekToFileOffset:offset];
        NSData *data = [handle readDataToEndOfFile];
        [handle closeFile];
        NSString *text = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
        return text ?: @"";
    } @catch (NSException *exception) {
        return [NSString stringWithFormat:@"(could not read the log: %@)", exception.reason];
    }
}

- (void)webView:(WKWebView *)webView didFailProvisionalNavigation:(WKNavigation *)navigation withError:(NSError *)error {
    self.webView.hidden = YES;
    self.statusLabel.hidden = NO;
    self.statusLabel.text = @"إعادة المحاولة…";
    self.attempts = 0;
    [self performSelector:@selector(connect) withObject:nil afterDelay:1];
}

@end
