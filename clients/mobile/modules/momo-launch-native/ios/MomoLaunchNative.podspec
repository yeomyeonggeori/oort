Pod::Spec.new do |s|
  s.name           = 'MomoLaunchNative'
  s.version        = '1.0.0'
  s.summary        = 'The night sky and the comet that open the app.'
  s.description    = 'A layer over the window from the moment it exists. It continues the launch ' \
                     'screen, waits with a small comet, and opens the app when JavaScript says it ' \
                     'is ready. The motion is UIKit-free so a command-line check can run it.'
  s.author         = 'oort'
  s.homepage       = 'https://oor7.com'
  s.license        = { :type => 'Apache-2.0', :text => 'See LICENSE at the repository root.' }
  s.platforms      = { :ios => '16.4' }
  s.source         = { :git => '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'

  s.source_files = '**/*.{h,m,mm,swift}'
end
